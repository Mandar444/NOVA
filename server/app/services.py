"""Recognition + bounded tutor orchestration. Model output is validated before anything is returned."""

from __future__ import annotations

import asyncio
import contextvars
import logging
import os
import re
import time
from typing import Any

from pydantic import TypeAdapter, ValidationError

from .config import MAX_ACTIONS, MAX_EQUATION_CHARS, MAX_NOTE_CHARS, MAX_SPEAK_CHARS, settings
from .errors import ApiError
from .images import decode_png
from .maths.arith import check_arith, looks_arithmetic
from .maths.hints import arith_hint
from .maths.notation import differential_equation, notation_issue
from .maths.worked import is_power_integrand, worked_solution
from .maths import lesson_figures, lesson_scene
from .maths.graph import graph
from .maths.linear import MathError, check_step, fmt, is_isolated, parse_equation, solution_set
from .maths.solve import SolveError, _RAW_SYMPY, run as solve_run, tokenize as solve_tokenize, verify_content
from .maths.steps import explained_steps, next_step, solution_steps
from .timing import remaining_s
from .providers.bharatcode import BharatCodeClient, parse_json_object, provider
from .providers.prompts import TEACH_INSTRUCTIONS, PRACTICE_INSTRUCTIONS, SOLVE_ANY_INSTRUCTIONS, EXAM_NOTE, EXAM_REVIEW, PAPER_INSTRUCTIONS, RECOGNIZE_INSTRUCTIONS, RECOGNIZE_USER, TUTOR_INSTRUCTIONS
from .schemas.models import (
    Action,
    CheckResponse,
    PlotPayload,
    RecognizeRequest,
    RecognizeResponse,
    RequestContext,
    TutorRequest,
    TutorResponse,
)

log = logging.getLogger("nova.services")
_action_adapter = TypeAdapter(Action)
_CTRL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")

# Two independent reads; disagreement becomes a clarification question instead of a silent guess.
RECOGNIZE_VOTES = max(1, min(3, int(os.environ.get("NOVA_RECOGNIZE_VOTES", "1"))))
RECOGNIZE_GRACE_S = float(os.environ.get("NOVA_RECOGNIZE_GRACE_S", "3"))  # extra wait for the second vote
RECOGNIZE_EFFORT = os.environ.get("NOVA_RECOGNIZE_EFFORT", "") or None  # e.g. "low" to let the model reason


_LATEX = [
    (re.compile(r"\\[dt]?frac\{([^{}]*)\}\{([^{}]*)\}"), lambda m: f"{_wrap(m.group(1))}/{_wrap(m.group(2))}"),
    (re.compile(r"\\sqrt\{([^{}]*)\}"), lambda m: "√" + _wrap(m.group(1))),
    (re.compile(r"\^\{?\\circ\}?"), lambda m: "°"),
    (re.compile(r"\^\{(\d)\}"), lambda m: "^" + m.group(1)),
]
_LATEX_WORDS = {r"\theta": "θ", r"\pi": "π", r"\alpha": "α", r"\beta": "β", r"\cdot": "·", r"\times": "×", r"\div": "÷",
                r"\leq": "≤", r"\geq": "≥", r"\le": "≤", r"\ge": "≥", r"\neq": "≠", r"\infty": "∞", r"\sin": "sin", r"\cos": "cos",
                r"\tan": "tan", r"\left": "", r"\right": "", r"\,": " ", r"\(": "", r"\)": "", r"\[": "", r"\]": "", "$": ""}


def _wrap(t: str) -> str:
    t = t.strip()
    return t if re.fullmatch(r"[\w√.]+", t) else f"({t})"


def delatex(s: str) -> str:
    """Models sometimes answer in LaTeX; students read plain maths (frac of sqrt 3 over 2 -> √3/2)."""
    if "\\" not in s and "$" not in s:
        return s
    for _ in range(3):
        for pat, fn in _LATEX:
            s = pat.sub(fn, s)
    for a, b in _LATEX_WORDS.items():
        s = s.replace(a, b)
    return s


def clean_text(s: Any, limit: int) -> str:
    if not isinstance(s, str):
        return ""
    s = delatex(s)
    s = _CTRL.sub("", s).replace("<", "‹").replace(">", "›").strip()
    return s[:limit]


_ASCII_MATH = {"−": "-", "–": "-", "×": "*", "÷": "/", "²": "^2", "³": "^3", "\\times": "*", "\\cdot": "*", "\\div": "/", "\\": ""}


_SUP_RUN = re.compile("[⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺ⁿ]+")
_SUP_DIGITS = str.maketrans("⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺ⁿ", "0123456789-+n")


def clean_math(s: Any, limit: int = MAX_EQUATION_CHARS) -> str:
    if not isinstance(s, str):
        return ""
    s = delatex(s)
    s = _CTRL.sub("", s)
    # a whole run of superscript digits is ONE exponent/limit: "¹²" → "^(12)" (not "¹^2"); single ones stay "^2"
    s = _SUP_RUN.sub(lambda m: "^" + (m.group(0).translate(_SUP_DIGITS) if len(m.group(0)) == 1 else "(" + m.group(0).translate(_SUP_DIGITS) + ")"), s)
    for a, b in _ASCII_MATH.items():
        s = s.replace(a, b)
    s = re.sub(r"\s+", " ", s).strip()
    return s[:limit]


def _norm_reading(s: str) -> str:
    """Compare readings by their maths, not their formatting: (7)/(2) == 7/2, 2·x == 2*x == 2x, ÷ == /."""
    t = re.sub(r"\s+", "", s).lower()
    for a, b in (("×", "*"), ("·", "*"), ("÷", "/"), ("−", "-"), ("–", "-"), ("…", "..."), ("²", "^2"), ("³", "^3")):
        t = t.replace(a, b)
    prev = None
    while prev != t:  # drop brackets around a single number or letter
        prev = t
        t = re.sub(r"\(([a-z0-9.]+)\)", r"\1", t)
    t = re.sub(r"(\d)\*([a-z(])", r"\1\2", t)  # 2*x -> 2x
    return t


# ------------------------------------------------------------ recognition


VISION_FALLBACK_MODEL = os.environ.get("NOVA_VISION_FALLBACK_MODEL", "qwen4-35b-a3b").strip()
VISION_PRIMARY_TIMEOUT_S = float(os.environ.get("NOVA_VISION_PRIMARY_TIMEOUT_S", "18"))


async def _read_once(images: list[str], user: str, rid: str, temperature: float) -> dict:
    max_tok = 700 if not RECOGNIZE_EFFORT else 3000
    used_model = settings.model
    if isinstance(provider, BharatCodeClient) and VISION_FALLBACK_MODEL and VISION_FALLBACK_MODEL != settings.model:
        try:
            reply = await provider.generate(
                RECOGNIZE_INSTRUCTIONS, user, images, max_tokens=max_tok, request_id=rid,
                effort=RECOGNIZE_EFFORT, temperature=temperature, timeout_s=VISION_PRIMARY_TIMEOUT_S,
            )
        except ApiError as e:
            left = remaining_s()
            if e.code not in ("TIMEOUT", "MODEL_BUSY", "PROVIDER_ERROR") or (left is not None and left < 3.0):
                raise
            log.warning("vision primary %s failed (%s); failing over to %s", settings.model, e.code, VISION_FALLBACK_MODEL)
            used_model = VISION_FALLBACK_MODEL
            reply = await provider.generate(
                RECOGNIZE_INSTRUCTIONS, user, images, max_tokens=max_tok, request_id=rid,
                effort=RECOGNIZE_EFFORT, temperature=temperature, model_override=VISION_FALLBACK_MODEL, timeout_s=25.0,
            )
    else:
        reply = await provider.generate(RECOGNIZE_INSTRUCTIONS, user, images, max_tokens=max_tok, request_id=rid, effort=RECOGNIZE_EFFORT, temperature=temperature)
    if reply.incomplete:
        raise ApiError("INVALID_MODEL_OUTPUT", "The model's reading was cut off. Retry.", rid)
    try:
        obj = parse_json_object(reply.text)
    except ValueError:
        log.warning("unparseable recognition output: %r", reply.text[:300])
        raise ApiError("INVALID_MODEL_OUTPUT", "The model did not return a readable transcription. Retry.", rid)
    obj["_latency"] = reply.latency_ms
    obj["_model"] = used_model
    return obj


def _parse_reading(obj: dict) -> tuple[str, str, list[str], bool]:
    status = obj.get("status") if obj.get("status") in ("expression", "incomplete", "none", "ambiguous") else "expression"
    raw = clean_math(obj.get("rawText"), 400)
    alts: list[str] = []
    for a in obj.get("alternatives") if isinstance(obj.get("alternatives"), list) else []:
        t = clean_math(a)
        if t and _norm_reading(t) != _norm_reading(raw) and all(_norm_reading(t) != _norm_reading(x) for x in alts):
            alts.append(t)
    needs = bool(obj.get("needsClarification")) or status == "ambiguous"
    if not raw:
        status, needs = "none", False
    if raw and status != "incomplete" and raw.rstrip().endswith(("=", "+", "-", "*", "/")):
        status = "incomplete"
    return status, raw, alts, needs


async def recognize(req: RecognizeRequest) -> RecognizeResponse:
    rid = str(req.context.requestId)
    images = [decode_png(req.regionPng, "regionPng", rid)]
    problem_hint = ""
    if req.problemPng:
        images.append(decode_png(req.problemPng, "problemPng", rid))
        problem_hint = "The second image is the selected problem, for context only; do NOT transcribe it and do NOT use it to correct the first image. "
    user = RECOGNIZE_USER.format(problem_hint=problem_hint, w=req.regionWidth, h=req.regionHeight)
    temps = [0.0, 0.7, 0.4][:RECOGNIZE_VOTES]
    # Don't make the student wait for the slowest vote: once one reading is back, the others get a short grace.
    tasks = [asyncio.ensure_future(_read_once(images, user, rid, t)) for t in temps]
    done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    while pending and not any(t.exception() is None for t in done):
        more, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
        done |= more
    if pending:
        more, pending = await asyncio.wait(pending, timeout=RECOGNIZE_GRACE_S)
        done |= more
        for t in pending:
            t.cancel()
    results = [t.exception() if t.exception() is not None else t.result() for t in tasks if t in done]
    ok = [r for r in results if isinstance(r, dict)]
    if not ok:
        err = results[0]
        raise err if isinstance(err, ApiError) else ApiError("PROVIDER_ERROR", "Reading failed.", rid)
    status, raw, alts, needs = _parse_reading(ok[0])
    latency = max(int(r.get("_latency", 0)) for r in ok)
    # self-consistency: a second independent reading that differs means the ink is genuinely unclear
    for other in ok[1:]:
        o_status, o_raw, o_alts, _ = _parse_reading(other)
        if o_raw and raw and _norm_reading(o_raw) != _norm_reading(raw):
            needs = True
            if all(_norm_reading(o_raw) != _norm_reading(a) for a in alts):
                alts.insert(0, o_raw)
        elif not raw and o_raw:
            status, raw, alts, needs = o_status, o_raw, o_alts, True
    alts = alts[:3]
    if status == "incomplete" and not raw.rstrip().endswith("="):
        needs = False  # still being written: read it again when it is finished, don't interrupt
    # a line ending in "=" is finished (it asks for the answer): a doubtful character there must be confirmed, not guessed
    if len(_norm_reading(raw)) <= 3 and "=" not in raw:
        needs = False  # a label on a diagram ("x", "A", "6", "40°"): never worth interrupting the student
    if needs and not alts:
        needs = bool(ok[0].get("needsClarification")) and len(ok) == 1
    note = {
        "incomplete": "This line looks unfinished.",
        "none": "No maths was found in this area.",
        "ambiguous": "Some symbols could be read more than one way.",
    }.get(status)
    return RecognizeResponse(
        context=req.context, status=status, rawText=raw, alternatives=alts, needsClarification=needs,
        note=note, model=str(ok[0].get("_model", settings.model)), latencyMs=latency,
    )


# ------------------------------------------------------------------ check


def run_check(ctx: RequestContext, problem: str, current: str, confirmed: bool) -> CheckResponse:
    if not confirmed:
        return CheckResponse(
            context=ctx,
            status="needs_clarification",
            message="Confirm the reading of both lines before checking. A reading error is not your mistake.",
        )
    if looks_arithmetic(current):
        a = check_arith(current)
        return CheckResponse(context=ctx, status=a.status, message=a.message, scope="arithmetic_v1")  # type: ignore[arg-type]
    r = check_step(problem, current)
    return CheckResponse(
        context=ctx,
        status=r.status,  # type: ignore[arg-type]
        message=r.message,
        problemSolution=r.problemSolution,
        currentSolution=r.currentSolution,
        parsedProblem=r.parsedProblem,
        parsedCurrent=r.parsedCurrent,
    )


# ------------------------------------------------------------------ tutor


def _known_regions(req: TutorRequest) -> set[str]:
    ids = set(req.regionIds) | {req.context.regionId, "page"}
    if req.problem:
        ids.add(req.problem.regionId)
    if req.current:
        ids.add(req.current.regionId)
    return ids


def _unique_solution(problem: str | None) -> str | None:
    if not problem:
        return None
    try:
        s = solution_set(*parse_equation(problem))
    except MathError:
        return None
    return fmt(s.value) if s.kind == "unique" and s.value is not None else None


def _redact_answer(text: str, answer: str | None) -> str:
    if not answer:
        return text
    pat = re.compile(r"\bx\s*=\s*" + re.escape(answer) + r"(?!\d|[./]\d)")
    return pat.sub("x = ?", text)


def _redact_value(text: str, value: str | None) -> str:
    """Arithmetic: hide '= 5' / 'is 5' / 'equals 5' style reveals in hints."""
    if not value:
        return text
    pat = re.compile(r"(=|\bis|\bequals|\bmakes|\bgives)\s*" + re.escape(value) + r"(?!\d|[./]\d)", re.IGNORECASE)
    return pat.sub(lambda m: m.group(1) + " ?", text)


def _plot_payload(expression: str, x_min: float | None = None, x_max: float | None = None) -> PlotPayload:
    g = graph(expression, x_min, x_max)
    return PlotPayload(**g.payload())


def _graph_explanation(p: PlotPayload) -> str:
    if p.kind == "equation":
        sols = [pt["label"] for pt in p.points if pt.get("kind") == "solution"]
        lead = f"Graph of both sides of {p.normalized}."
        if sols:
            return f"{lead} They cross at {', '.join(sols)}, so that is the solution."
        return f"{lead} {p.note}"
    roots = [pt["label"] for pt in p.points if pt.get("kind") == "root"]
    inter = [pt["label"] for pt in p.points if pt.get("kind") == "intercept"]
    bits = [f"Graph of {p.normalized}."]
    if inter:
        bits.append(f"It crosses the y-axis at {inter[0]}.")
    if roots:
        bits.append(f"It meets the x-axis at {', '.join(roots[:4])}.")
    return " ".join(bits)


_FULL = re.compile(
    r"\b(full|complete|whole|worked|step[- ]by[- ]step)\b.*\b(solution|answer|working|steps?)\b|\b(show|give|tell)\b.*\b(answer|solution|all (the )?steps)\b"
    r"|\bsolve (it|this|the whole)\b|\bwhat is the answer\b",
    re.IGNORECASE,
)
_DETAIL: contextvars.ContextVar[str | None] = contextvars.ContextVar("tutor_detail", default=None)
_NOTE: contextvars.ContextVar[str | None] = contextvars.ContextVar("tutor_note", default=None)


def wants_full_solution(req: TutorRequest) -> bool:
    """The student explicitly asked for the worked solution (never in an unrevealed exam)."""
    return bool(req.question and _FULL.search(req.question)) and not (req.exam and not req.exam.reveal)


def _build_prompt(req: TutorRequest, known: set[str], check: CheckResponse | None) -> str:
    lines = [f"INTENT: {req.intent}", f"KNOWN_REGIONS: {', '.join(sorted(known))}", f"SELECTED_REGION: {req.context.regionId}"]
    lines.append("STUDENT_WORK:")
    if req.problem:
        lines.append(f"  problem (region {req.problem.regionId}, {'confirmed' if req.problem.accepted else 'unconfirmed reading'}): {req.problem.text}")
    else:
        lines.append("  problem: (none selected)")
    if req.current:
        lines.append(f"  current step (region {req.current.regionId}, {'confirmed' if req.current.accepted else 'unconfirmed reading'}): {req.current.text}")
    else:
        lines.append("  current step: (no working yet)")
    if check:
        lines.append(f"CHECK RESULT (deterministic, scope {check.scope}): {check.status} - {check.message}")
        if check.problemSolution:
            lines.append(f"  problem solution: {check.problemSolution}; current line solution: {check.currentSolution}")
    if req.pageLines:
        lines.append("PAGE_LINES (everything written on this page, top to bottom; context only):")
        for pl in req.pageLines[:30]:
            lines.append(f"  [{pl.regionId}] {pl.text}")
    if not req.problem and not req.current:
        lines.append("NOTE: nothing is selected, so the question is about the page or maths in general, not a particular line.")
    if req.history:
        lines.append("HISTORY of this problem (oldest first):")
        for t in req.history[-6:]:
            lines.append(f"  {'NOVA' if t.role == 'tutor' else 'student'}: {t.text}")
        if sum(1 for t in req.history[-4:] if t.role == "tutor") >= 2:
            lines.append("NOTE: you have already given hints here; if the student is still stuck, change the approach.")
    if wants_full_solution(req):
        lines.append("FULL SOLUTION REQUESTED: give the ordered worked solution with a reason for each step (write_lines).")
    elif req.current and not req.current.accepted and req.intent in ("ask", "hint", "explain"):
        lines.append(
            f"READING UNCONFIRMED: NOVA may have misread the line \"{req.current.text}\". Do not judge it yet: in \"say\" only ask the "
            "student to confirm what they wrote (offer the likely alternative), \"next\" = \"Tap the line to correct it if NOVA misread it.\", no actions."
        )
    lines.append({
        "hint": "TEACHING MODE: hint. Give one useful next thought or question; leave their next line and the final answer to them.",
        "explain": "TEACHING MODE: explain. Explain the idea and WHY clearly, using their own work as the example; you may show how a step works, but leave the final value to them.",
        "solution": "TEACHING MODE: solution. Give the complete ordered worked solution, one step per line with its reason; hold nothing back.",
        "next": "TEACHING MODE: next step. Give exactly ONE next line as a write_equation (the very next step from their current line) and one short sentence saying why. Do not go further, do not give the final answer unless this single step reaches it.",
    }[teaching_mode(req)])
    # ---- Adaptive level, language, repeated confusion, resume, and Learn Together mode
    level = getattr(req, "level", "beginner")
    lines.append({
        "beginner": "STUDENT LEVEL: beginner. Use simple everyday language, familiar analogies, and minimal jargon. Define any unfamiliar term before using it.",
        "intermediate": "STUDENT LEVEL: intermediate. Explain mathematical operations, formulas, and clear step-by-step reasoning.",
        "advanced": "STUDENT LEVEL: advanced. Be concise and technical using proper mathematical notation.",
    }[level])
    lang = _effective_language(req)
    if lang == "hi":
        lines.append("LANGUAGE: Hindi (Devanagari script). Explain warmly and naturally in Hindi while keeping every mathematical expression, symbol, and number exact.")
    elif lang == "hinglish":
        lines.append("LANGUAGE: Hinglish (natural conversational Hindi in Roman letters + English maths terms, e.g. 'Koi problem nahi! Ise simple example se samajhte hain.'). Keep every mathematical expression and number exact.")
    if getattr(req, "teachMode", None) == "learn" and teaching_mode(req) != "solution":
        lines.append("LEARN TOGETHER MODE: guide the student ONE step at a time. Ask what operation or move they want to try next, offer a gentle nudge, and celebrate correct ideas. Never dump the whole solution.")
    q_text = req.question or ""
    if _STUCK_RE.search(q_text):
        lines.append(
            "ADAPTIVE RECOVERY (student is still confused): DO NOT repeat the previous explanation. "
            "1) Name the exact concept causing difficulty. 2) Use a completely DIFFERENT approach or everyday analogy. "
            "3) Give ONE tiny simple example. 4) Connect it back to their active problem. 5) End with one short optional check question."
        )
    if _RESUME_RE.search(q_text) and (req.problem or req.current):
        active = (req.current or req.problem).text  # type: ignore[union-attr]
        lines.append(f"RESUME LESSON: the student is ready to return from their side question. Smoothly resume the active problem ({active}) from the next appropriate step.")
    if _WRONG_GUESS_RE.search(q_text):
        lines.append("STUDENT ATTEMPT: check the student's proposed answer carefully against the active equation/CHECK RESULT. If wrong, never agree — kindly demonstrate the error by substitution and explain the misconception.")
    if req.exam:
        note = EXAM_REVIEW if req.exam.reveal else EXAM_NOTE
        lines.append(note.format(number=req.exam.number, text=req.exam.text, answer=req.exam.answer))
    lines.append(f"QUESTION: {req.question or '(no question typed; give the most useful single hint for the intent)'}")
    return "\n".join(lines)


_HINDI_SCRIPT_RE = re.compile(r"[\u0900-\u097f]")
_HINDI_REQ_RE = re.compile(r"\b(in hindi|hindi mein|hindi me|हिन्दी|हिंदी)\b", re.IGNORECASE)
_HINGLISH_RE = re.compile(r"\b(samjhao|samajh nahi|samjha do|mujhe|ye step|kaise|kyu|kyun|batao|nahi aaya|matlab)\b", re.IGNORECASE)
_STUCK_RE = re.compile(r"\b(still don['’]?t understand|don['’]?t get it|still confused|explain simpler|samajh nahi|not clear|didn['’]?t understand|i['’]?m lost)\b", re.IGNORECASE)
_RESUME_RE = re.compile(r"\b(ok(?:ay)?,?\s*continue|continue|back to (?:the |my )?(?:problem|question)|resume|let['’]?s go back|ab aage)\b", re.IGNORECASE)
_WRONG_GUESS_RE = re.compile(r"(?:is it|answer is|i think|i got|equals?|=)\s*-?\d+", re.IGNORECASE)
_INTERNAL_LEAK_RE = re.compile(r"^\s*(?:ask (?:the )?student to|instruction:|note to tutor:|system:).*$", re.IGNORECASE | re.MULTILINE)


def _effective_language(req: TutorRequest) -> str:
    q = req.question or ""
    if _HINDI_SCRIPT_RE.search(q) or _HINDI_REQ_RE.search(q):
        return "hi"
    if _HINGLISH_RE.search(q):
        return "hinglish"
    return getattr(req, "language", "en")


def _strip_internal_instructions(text: str | None) -> str | None:
    if not text:
        return text
    cleaned = _INTERNAL_LEAK_RE.sub("", text).strip()
    return re.sub(r"\s{2,}", " ", cleaned) if cleaned else None


_WRITE_QUESTION = re.compile(r"^\s*(please\s+)?(write|copy|put)\s+(down\s+)?(this|the|my)\s+question\b", re.IGNORECASE)


def _is_students_step(req: TutorRequest, line: str, hide: bool) -> bool:
    """A line that is a correct transformed form of the problem (2x + 6 = 14 for 2(x + 3) = 14) is the student's next step."""
    # "write", "add", "list", "formula"... never switch this off: only the teaching mode (hide) and an explicit full solution do
    if not hide or not req.problem or wants_full_solution(req):
        return False
    try:
        return check_step(req.problem.text, line).status in ("equivalent", "solved") and _shape_eq(line) != _shape_eq(req.problem.text)
    except (MathError, ValueError, ZeroDivisionError):
        return False


_TOK = r"(?:\d+(?:\.\d+)?|(?<![A-Za-z])[a-z](?![A-Za-z])|[()+\-−*/^²³×·])"
_EQ_IN_TEXT = re.compile(rf"{_TOK}(?:[ ]*{_TOK})*[ ]*=[ ]*{_TOK}(?:[ ]*{_TOK})*")
_SENTENCE = re.compile(r"[^.!?]*(?:[.!?](?!\d)|$)")


_EXPLAIN_Q = re.compile(r"\b(why|explain\w*|understand\w*|meaning|mean|concept|reason|how (does|do|did|is|come))\b", re.IGNORECASE)


def teaching_mode(req: TutorRequest) -> str:
    """What the student asked for decides what NOVA shows.
    solution: an explicit request for the worked solution (or Solve/complete, or a finished test's review): ordered,
              checked steps; nothing is withheld.
    explain:  the idea and the why, using the student's own work as the example. The reply text is not filtered; NOVA
              still does not write their next line or the final value onto the page for them.
    hint:     one useful next thought; the student's next line and the final answer stay theirs to find.
    A test question that has not been revealed is always hint."""
    if req.exam and not req.exam.reveal:
        return "hint"
    if req.intent == "hint":
        return "hint"
    if req.intent == "complete" and not wants_full_solution(req):
        return "next"  # Next step: exactly one checked step, never the whole solution
    if wants_full_solution(req) or (req.exam and req.exam.reveal) or (getattr(req, "teachMode", None) == "solve" and req.intent != "explain"):
        return "solution"
    if req.intent == "explain" or (req.intent == "ask" and _EXPLAIN_Q.search(req.question or "")):  # a typed question decides; the Hint button stays a hint
        return "explain"
    return "hint"


def _gives_value(sentence: str, values: list[str], written: set[str]) -> bool:
    for v in values:
        if any(re.search(r"=" + re.escape(v.replace(" ", "").lower()) + r"$", w) for w in written):
            continue  # the student already wrote this value: NOVA may talk about it
        if re.search(r"(=|\bis|\bequals|\bmakes|\bgives)\s*" + re.escape(v) + r"(?![\d.]*\d|/\d)", sentence, re.IGNORECASE):
            return True
    return False


def _hint_text(req: TutorRequest, text: str | None, values: list | tuple = ()) -> str | None:
    """Hint mode only: a sentence that hands over the student's next line or the final answer is left out whole
    (never patched mid-sentence). Lines already on the page (the student's own work) can still be quoted."""
    if not text or teaching_mode(req) != "hint":
        return text
    vals = [str(v) for v in values if v]
    written = {_shape_eq(x.text) for x in ([req.problem] if req.problem else []) + ([req.current] if req.current else []) + list(req.pageLines or []) if x and x.text}

    def leaks(sentence: str) -> bool:
        if _gives_value(sentence, vals, written):
            return True
        for m in _EQ_IN_TEXT.finditer(sentence):
            eq = m.group(0).strip(" +-−*/^×·").replace("−", "-")
            if "=" in eq and _shape_eq(eq) not in written and _is_students_step(req, eq, True):
                return True
        return False

    kept = [x for x in (m.group(0) for m in _SENTENCE.finditer(text)) if x.strip() and not leaks(x)]
    return " ".join(x.strip() for x in kept)


_TRY_IT = "Try that next step yourself, then I'll check it."


def _checked_solution(req: TutorRequest, actions: list, rid: str) -> list:
    """Solution mode: every equation line written must keep the problem's solutions. If a line breaks it (or the reply
    has no worked lines) and NOVA's engine can solve the problem, its exact ordered steps are written instead."""
    if not req.problem or not req.problem.text:
        return actions
    prob = req.problem.text
    ws = worked_solution(prob)
    if ws:
        lines, final, _rule = ws
        sol = _action_adapter.validate_python({"id": f"{rid}:s", "type": "write_lines", "anchorRegionId": req.problem.regionId if req.problem.regionId in _known_regions(req) else "page",
                                               "title": "Full solution", "lines": [clean_math(x, 80) for x in lines], "inks": ["black"] + ["blue"] * (len(lines) - 1)})
        sol.verified = [True] * len(sol.lines)
        return [a for a in actions if a.type != "write_lines"] + [sol]
    exact = engine_value(prob)
    if exact:
        return _checked_value(prob, exact, actions, rid)

    def broken(line: str) -> bool:
        eq = re.split(r"\s{2,}|\s+\(|\s+[-–—]\s", line, maxsplit=1)[0]
        if "=" not in eq:
            return False
        try:
            return check_step(prob, eq).status == "different"
        except (MathError, ValueError, ZeroDivisionError):
            return False

    written = [a for a in actions if a.type == "write_lines"]
    if written and not any(broken(x) for a in written for x in a.lines):
        return actions
    try:
        steps = explained_steps(prob)
    except (MathError, ValueError, ZeroDivisionError):
        steps = None
    if not steps:
        for a in written:  # no exact solver for this form: keep only the lines that hold
            keep = [k for k, x in enumerate(a.lines) if not broken(x)]
            a.lines = [a.lines[k] for k in keep]
            a.inks = [a.inks[k] for k in keep if k < len(a.inks)]
            a.verified = [a.verified[k] for k in keep if k < len(a.verified)]
        return [a for a in actions if not (a.type == "write_lines" and not a.lines)]
    lines = [clean_math(prob, 80)] + [clean_math(f"{st['text']}   ({st['note']})" if st.get("note") else st["text"], 80) for st in steps]
    sol = _action_adapter.validate_python({"id": f"{rid}:s", "type": "write_lines", "anchorRegionId": "page", "title": "Worked solution",
                                           "lines": lines, "inks": ["black"] + ["blue"] * (len(lines) - 1)})
    sol.verified = [True] * len(lines)
    return [a for a in actions if a.type != "write_lines"] + [sol]


def _ends_with_value(line: str, value: str) -> bool:
    v = re.escape(value.replace(" ", ""))
    return bool(re.search(r"=\s*" + v + r"(\s*\(|\s*$)", line.replace(" ", "").replace("−", "-")))


def engine_value(problem: str | None) -> str | None:
    """The exact value of a closed problem (an integral, a derivative, an arithmetic expression), if NOVA's engine has it."""
    if not problem or "=" in problem.replace("==", ""):
        return None
    try:
        r = solve_run(problem.strip() + " =", "auto")
    except Exception:
        return None
    return r.answer if r.status == "answered" and r.answer else None


_SPOKEN_POW = {"squared": "²", "cubed": "³"}
_WORD_NUM = {"zero": 0, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10,
             "eleven": 11, "twelve": 12, "twenty": 20, "hundred": 100}


def _spoken_number(w: str) -> str | None:
    w = w.strip().lower().strip(".,?!")
    if re.fullmatch(r"-?\d+(\.\d+)?", w):
        return w
    return str(_WORD_NUM[w]) if w in _WORD_NUM else None


def topic_expression(question: str) -> str | None:
    """'Help me understand integration of x squared' → '∫ x² dx' (only when the expression is plainly stated)."""
    m = re.search(r"\b(?:integrat\w*|integral)\s+of\s+([a-z0-9 ^²³+\-]+?)(?:\s+(?:from|between)\s+(\S+)\s+(?:to|and)\s+(\S+?))?[?.!]*$", question.strip(), re.I)
    if m:
        body = re.sub(r"\s+(squared|cubed)\b", lambda k: _SPOKEN_POW[k.group(1).lower()], m.group(1).strip())
        if re.fullmatch(r"[a-z0-9 ^²³+\-]{1,30}", body, re.I):
            if m.group(2):
                lo, hi = _spoken_number(m.group(2)), _spoken_number(m.group(3))
                if lo is None or hi is None:
                    return None  # limits were said but not understood: never drop them silently
                return f"∫_{lo}^{hi} {body} dx"
            if re.search(r"\b(from|between)\b", question, re.I):
                return None  # a "from ..." that did not parse: no indefinite integral in its place
            return f"∫ {body} dx"
    m = re.search(r"\b(?:differentiat\w*|derivative of)\s+([a-z0-9 ^²³+\-]+?)[?.!]*$", question.strip(), re.I)
    if m:
        body = re.sub(r"\s+(squared|cubed)\b", lambda k: _SPOKEN_POW[k.group(1).lower()], m.group(1).strip())
        if re.fullmatch(r"[a-z0-9 ^²³+\-]{1,30}", body, re.I):
            return f"d/dx({body})"
    return None


def _max_var_degree(text: str) -> int:
    """Highest explicit integer power of a variable found in text (e.g. x³ or x^3 -> 3; x² -> 2)."""
    t = text.translate(str.maketrans("⁰¹²³⁴⁵⁶⁷⁸⁹", "0123456789"))
    degs = [int(m.group(1)) for m in re.finditer(r"[a-zθ]\s*\^\s*(\d+)", t, re.I)]
    degs += [int(m.group(1)) for m in re.finditer(r"[a-zθ](\d+)", t, re.I) if int(m.group(1)) >= 2]
    return max(degs, default=1 if re.search(r"[a-zθ]", t, re.I) else 0)


def topic_rules(text: str) -> tuple[str, list[str]]:
    """The rule(s) a maths topic rests on — what the student needs, never the answer to their question."""
    t = text.lower()
    if "∫" in text or "integra" in t:
        definite = bool(re.search(r"∫\s*_|from\s+\S+\s+to", text))
        body = re.sub(r"^.*?∫\s*(?:_\{?[^}\s^]*\}?\s*\^\{?[^}\s]*\}?)?", "", text)
        body = re.sub(r"\bd[a-zθ]\b.*$", "", body)
        if is_power_integrand(body):
            rules = ["∫ xⁿ dx = xⁿ⁺¹/(n + 1) + C   (n ≠ −1)"]
            if definite:
                rules.append("∫ₐᵇ f(x) dx = F(b) − F(a),  F = antiderivative")
            return "Integration: the power rule", rules
        rules = ["Find an antiderivative F with F′ = f"]
        if definite:
            rules.append("∫ₐᵇ f(x) dx = F(b) − F(a)")
        return "Integration", rules
    if "d/d" in t or "differentiat" in t or "derivative" in t:
        rules = ["d/dx(xⁿ) = n·xⁿ⁻¹"]
        if "sin" in t or "cos" in t:
            rules.append("d/dx(sin x) = cos x,  d/dx(cos x) = −sin x")
        return "Differentiation", rules
    if "=" in text:
        deg = _max_var_degree(text)
        if deg == 2 and not re.search(r"sin|cos|tan|log|ln|exp|√|sqrt", t):
            return "Quadratic equations", ["ax² + bx + c = 0: factorise, or", "x = (−b ± √(b² − 4ac)) / 2a"]
        if deg >= 3:
            return "Polynomial equations", ["Try the Rational Root Theorem or factoring", "to lower the degree step by step"]
        if re.search(r"[a-z]", t):
            return "Solving an equation", ["Do the same thing to both sides", "until the letter is alone"]
    return "", []


def _canvas_teaching(req: TutorRequest, actions: list, rid: str, explanation: str) -> list:
    """Hint / explain about some maths must leave useful maths on the page, not only words in the chat:
    when the model wrote nothing, NOVA writes the expression and the rule it rests on (never the final value)."""
    if any(a.type in ("write_lines", "write_table", "draw_figure", "write_equation", "plot_function", "draw_groups") for a in actions):
        return actions
    if req.current:
        return actions  # feedback on a step of their own sits on that line already
    expr = req.problem.text if req.problem else topic_expression(req.question or "")
    title, rules = topic_rules(" ".join(x for x in (expr or "", req.question or "") if x))
    if not rules:
        return actions
    lines = ([clean_math(expr, 80)] if expr else []) + [clean_math(r, 80) for r in rules]
    anchor = req.problem.regionId if req.problem else "page"
    act = _action_adapter.validate_python({"id": f"{rid}:w", "type": "write_lines", "anchorRegionId": anchor, "title": title,
                                           "lines": lines, "inks": ["black"] + ["blue"] * (len(lines) - 1)})
    act.verified = [True] * len(lines)
    return actions + [act]


def _checked_value(prob: str, exact: str, actions: list, rid: str) -> list:
    """A closed problem with an exact value: the written working must end on that value. A line that states a different
    final value is dropped, and the checked result is written last (marked as checked by NOVA's engine)."""
    written = [a for a in actions if a.type == "write_lines"]
    if not written:
        written = [_action_adapter.validate_python({"id": f"{rid}:s", "type": "write_lines", "anchorRegionId": "page", "title": "Worked solution",
                                                    "lines": [clean_math(prob, 80)], "inks": ["black"]})]
        written[0].verified = [True]
        actions = [a for a in actions] + written
    sol = written[-1]
    tail = re.compile(r"=\s*(-?[\d.]+(?:\s*/\s*\d+)?)\s*(\(.*\))?\s*$")

    def same(a: str, b: str) -> bool:
        try:
            from fractions import Fraction
            return Fraction(a.replace(" ", "")) == Fraction(b.replace(" ", ""))
        except (ValueError, ZeroDivisionError):
            return a.replace(" ", "") == b.replace(" ", "")

    keep = []
    for k, line in enumerate(sol.lines):
        m = tail.search(line.replace("−", "-"))
        if m and k == len(sol.lines) - 1 and not same(m.group(1), exact):
            continue  # a wrong final value is never written
        keep.append(k)
    sol.lines = [sol.lines[k] for k in keep]
    sol.inks = [sol.inks[k] for k in keep if k < len(sol.inks)]
    sol.verified = [sol.verified[k] for k in keep if k < len(sol.verified)]
    has = any((m := tail.search(x.replace("−", "-"))) and same(m.group(1), exact) for x in sol.lines)
    if not has:
        sol.lines.append(clean_math(f"= {exact}   (checked by NOVA's engine)", 80))
        sol.inks.append("blue")
        sol.verified.append(True)
    else:
        sol.verified = [True if (m := tail.search(x.replace("−", "-"))) and same(m.group(1), exact) else (sol.verified[i] if i < len(sol.verified) else False) for i, x in enumerate(sol.lines)]
    return actions


def _validate_actions(raw_actions: Any, req: TutorRequest, known: set[str], answer: str | None, value: str | None = None) -> list[Any]:
    out: list[Any] = []
    if not isinstance(raw_actions, list):
        return out
    rid = str(req.context.requestId)
    mode = teaching_mode(req)
    hide = mode != "solution"  # the student's next line of an equation is theirs to write (hint and explain alike)
    hidden = [x for x in (answer, value) if x]
    for item in raw_actions:
        if len(out) >= MAX_ACTIONS:
            break
        if not isinstance(item, dict):
            continue
        typ = item.get("type")
        anchor = item.get("anchorRegionId")
        if anchor not in known:
            anchor = req.context.regionId
        aid = f"{rid}:{len(out)}"

        def red(t: str) -> str:
            return _hint_text(req, t, hidden) or ""

        try:
            if typ == "highlight_region":
                if any(o.type == "highlight_region" and o.anchorRegionId == anchor for o in out):
                    continue  # one highlight per line
                obj = {"id": aid, "type": typ, "anchorRegionId": anchor, "reason": red(clean_text(item.get("reason"), 120))}
            elif typ == "add_note":
                text = red(clean_text(item.get("text"), MAX_NOTE_CHARS))
                if not text:
                    continue
                obj = {"id": aid, "type": typ, "anchorRegionId": anchor, "text": text}
            elif typ == "write_equation":
                expr = clean_math(item.get("expression"))
                purpose = item.get("purpose") if item.get("purpose") in ("hint", "completion") else "hint"
                if purpose == "completion":
                    continue  # completion equations are produced only by the validated complete path
                if value and hide and re.search(r"=\s*" + re.escape(value) + r"\s*$", expr):
                    continue
                if hide and req.problem and not wants_full_solution(req):
                    try:
                        if check_step(req.problem.text, expr).status in ("equivalent", "solved"):
                            continue  # a correct next line is the student's step to take, not a hint
                    except (MathError, ValueError, ZeroDivisionError):
                        pass
                try:
                    l, r = parse_equation(expr)
                    solution_set(l, r)
                    if answer and is_isolated(l, r):
                        continue  # a hint must not reveal the solved form
                except MathError:
                    try:
                        solve_tokenize(expr)
                    except SolveError:
                        if mode != "explain":
                            continue  # explain may write a rule or formula the linear checker can't read (∫ xⁿ dx = …)
                obj = {"id": aid, "type": typ, "anchorRegionId": anchor, "expression": expr, "purpose": "hint", "verified": False}
            elif typ == "draw_groups":
                groups = [clean_text(g, 24) for g in (item.get("groups") or []) if clean_text(g, 24)]
                if not 2 <= len(groups) <= 4:
                    continue
                obj = {"id": aid, "type": typ, "anchorRegionId": anchor, "groups": groups, "caption": red(clean_text(item.get("caption"), 120))}
            elif typ == "plot_function":
                try:
                    x0 = float(item["xMin"]) if "xMin" in item else None
                    x1 = float(item["xMax"]) if "xMax" in item else None
                    plot = _plot_payload(clean_math(item.get("expression"), 200), x0, x1)
                    if "shadeFrom" in item and "shadeTo" in item:
                        a, b = sorted((float(item["shadeFrom"]), float(item["shadeTo"])))
                        if plot.xMin <= a < b <= plot.xMax and plot.kind == "function":
                            plot.shade = {"from": a, "to": b}
                except (MathError, TypeError, ValueError):
                    continue
                obj = {"id": aid, "type": typ, "anchorRegionId": anchor, "plot": plot.model_dump()}
            elif typ == "write_lines":
                lines_in, inks = [], []
                for x in (item.get("lines") or [])[:20]:
                    text, ink = (x, "blue") if isinstance(x, str) else ((x.get("text"), x.get("ink")) if isinstance(x, dict) else ("", ""))
                    text = clean_math(text, 80)
                    if text and _is_students_step(req, text, hide):
                        continue  # a correct next line is the student's step to take, not a note
                    if text and mode != "solution" and any(_ends_with_value(text, v) for v in hidden):
                        continue  # explain shows the working, the final value stays theirs
                    if text:
                        lines_in.append(text)
                        inks.append(ink if ink in ("blue", "red", "black") else "blue")
                if not lines_in:
                    continue
                obj = {"id": aid, "type": typ, "anchorRegionId": anchor if anchor in known else "page", "title": clean_text(item.get("title"), 60), "lines": lines_in, "inks": inks}
            elif typ == "write_table":
                header = [clean_math(x, 40) for x in (item.get("header") or []) if isinstance(x, str)][:8]
                rows = [[clean_math(c, 40) for c in r if isinstance(c, str)][:8] for r in (item.get("rows") or []) if isinstance(r, list)][:14]
                rows = [r for r in rows if r]
                if not header or not rows:
                    continue
                obj = {"id": aid, "type": typ, "anchorRegionId": anchor if anchor in known else "page", "title": clean_text(item.get("title"), 60), "header": header, "rows": rows}
            elif typ == "draw_figure":
                fig = _clean_figure(item)
                if fig is None:
                    continue
                obj = {"id": aid, "type": typ, "anchorRegionId": anchor if anchor in known else "page", **fig}
            elif typ == "speak":
                text = red(clean_text(item.get("text"), MAX_SPEAK_CHARS))
                if not text:
                    continue
                obj = {"id": aid, "type": typ, "anchorRegionId": anchor, "text": text}
            else:
                continue  # unknown action types are rejected
            out.append(_action_adapter.validate_python(obj))
        except ValidationError:
            continue
    return out


def _point_name(v: Any) -> str:
    return re.sub(r"[^A-Za-z0-9'′]", "", v if isinstance(v, str) else "")[:4]


def _clean_figure(item: dict) -> dict | None:
    """Keep only a figure that can be drawn: finite points, lines between known points, sane circles and labels."""
    import math

    points: dict[str, list[float]] = {}
    raw_points = item.get("points")
    if isinstance(raw_points, dict):
        for name, xy in list(raw_points.items())[:48]:
            n = _point_name(name)
            try:
                x, y = float(xy[0]), float(xy[1])
            except (TypeError, ValueError, IndexError, KeyError):
                continue
            if n and math.isfinite(x) and math.isfinite(y) and abs(x) <= 1e4 and abs(y) <= 1e4:
                points[n] = [x, y]
    if not points:
        return None

    def pairs(key: str, limit: int) -> list[list[str]]:
        out: list[list[str]] = []
        for p in item.get(key) or []:
            if isinstance(p, dict):
                p = [p.get("from"), p.get("to")]
            if not isinstance(p, (list, tuple)) or len(p) != 2:
                continue
            a, b = _point_name(p[0]), _point_name(p[1])
            if a in points and b in points and a != b and [a, b] not in out and [b, a] not in out:
                out.append([a, b])
        return out[:limit]

    segments = pairs("segments", 40)
    arrows = pairs("arrows", 16)
    dashed = [p for p in pairs("dashed", 24) if p not in segments and p[::-1] not in segments]
    circles = []
    for c in (item.get("circles") or [])[:4]:
        if not isinstance(c, dict):
            continue
        centre = _point_name(c.get("center") or c.get("centre"))
        try:
            r = float(c.get("radius"))
        except (TypeError, ValueError):
            continue
        if centre in points and math.isfinite(r) and 0 < r <= 1e4:
            circles.append({"center": centre, "radius": r, "label": clean_text(c.get("label"), 24)})
    if not segments and not dashed and not circles and not arrows:
        return None  # nothing to draw
    xs = [p[0] for p in points.values()] + [points[c["center"]][0] + s * c["radius"] for c in circles for s in (-1, 1)]
    ys = [p[1] for p in points.values()] + [points[c["center"]][1] + s * c["radius"] for c in circles for s in (-1, 1)]
    if max(max(xs) - min(xs), max(ys) - min(ys)) <= 0:
        return None
    side_labels = []
    for l in (item.get("sideLabels") or [])[:16]:
        if not isinstance(l, dict) or not isinstance(l.get("between"), (list, tuple)) or len(l["between"]) != 2:
            continue
        a, b = _point_name(l["between"][0]), _point_name(l["between"][1])
        text = clean_text(l.get("text"), 24)
        if a in points and b in points and a != b and text:
            side_labels.append({"between": [a, b], "text": text})
    angle_labels = []
    for l in (item.get("angleLabels") or [])[:10]:
        if isinstance(l, dict) and _point_name(l.get("at")) in points and clean_text(l.get("text"), 16):
            angle_labels.append({"at": _point_name(l.get("at")), "text": clean_text(l.get("text"), 16)})
    right = [n for n in dict.fromkeys(_point_name(x) for x in (item.get("rightAngles") or [])) if n in points][:8]
    notes = [t for t in (clean_text(x, 80) for x in (item.get("notes") or []) if isinstance(x, str)) if t][:5]
    return {
        "title": clean_text(item.get("title"), 60), "points": points, "segments": segments, "dashed": dashed, "arrows": arrows, "circles": circles,
        "sideLabels": side_labels, "angleLabels": angle_labels, "rightAngles": right, "notes": notes,
        # labelled diagrams (lessons) show what the labels say, not construction letters
        "hideNames": bool(item.get("hideNames")) or (bool(side_labels) and all(len(n) == 1 for n in points) and item.get("lesson") is True),
    }


_ANSWER_NUM = re.compile(r"-?\d+(?:\.\d+)?(?:\s*/\s*\d+)?")
_GIVE_UP = re.compile(r"\b(no idea|don'?t know|do not know|not sure|don'?t (understand|get it)|do not (understand|get it)|confused|lost|"
                      r"(explain|say) (it |that |this )?(again|more simply|simpler|differently|slowly)|simpler|more simply|too hard|before asking)\b", re.I)


_ANSWER_PHRASE = re.compile(r"(?:answer\s+is|answer:|it'?s|it\s+is|is\s+it|i\s+(?:think|got|get)|equals|=|slope\s+is|that'?s)\s*(-?\d+(?:\.\d+)?(?:\s*/\s*\d+)?)", re.I)


def student_answer(reply: str):
    """The one number the student gave as their answer, or None when it is unclear (several competing numbers)."""
    from fractions import Fraction
    t = reply.replace("÷", "/").strip()
    def val(s):
        try:
            return Fraction(s.replace(" ", ""))
        except (ValueError, ZeroDivisionError):
            return None
    if re.fullmatch(r"\s*-?\d+(?:\.\d+)?(?:\s*/\s*\d+)?\s*[.!?]?\s*", t):
        return val(t.rstrip(".!? "))  # just a number: "2", "2.0", "4/2"
    phrased = _ANSWER_PHRASE.findall(t)
    if phrased and len({val(x) for x in phrased}) == 1:
        return val(phrased[0])  # "my answer is 2; rise is 6 and run is 3" → 2
    nums = {val(x) for x in _ANSWER_NUM.findall(t)}
    return nums.pop() if len(nums) == 1 else None  # one number in a short sentence; several → unclear


def lesson_ack(state: dict | None, reply: str, exam=None) -> dict:
    """An immediate, exact verdict on the student's answer — only when the key was independently verified and the reply
    gives one clear answer. Never during an unrevealed test. No model call."""
    st = state or {}
    none = {"verdict": None, "text": None}
    if (exam and not exam.reveal) or st.get("key_verified") != "yes" or not st.get("pending_question") or not st.get("expected_answer"):
        return none
    if _GIVE_UP.search(reply or ""):
        return none
    from fractions import Fraction
    got = student_answer(reply or "")
    try:
        want = Fraction(st["expected_answer"].replace(" ", ""))
    except (ValueError, ZeroDivisionError):
        return none
    if got is None:
        return none
    shown = str(got.numerator) if got.denominator == 1 else f"{got.numerator}/{got.denominator}"
    if got == want:
        return {"verdict": "correct", "text": f"Yes — {shown} is right."}
    return {"verdict": "incorrect", "text": f"Not quite: you said {shown}, but the answer is {st['expected_answer']}."}


_VERDICT_OPENER = re.compile(r"^(yes|yep|yeah|correct|right|exactly|well done|great|good job|good|perfect|nice|spot on|not quite|close|almost|no|oops|that'?s (right|correct|not))\b", re.I)


def lesson_answer_check(pending: str | None, expected: str | None, reply: str, verified: bool = False) -> str | None:
    """NOVA's own check of the student's answer to the pending question (no model call). None when nothing can be checked."""
    if not pending or not expected:
        return None
    if _GIVE_UP.search(reply):
        return f"the student did not answer \"{pending}\" — they said they do not understand. Teach the idea again more simply; do not quiz."
    from fractions import Fraction
    got = student_answer(reply)
    try:
        want = Fraction(expected.replace(" ", ""))
    except (ValueError, ZeroDivisionError):
        return None
    if got is None:
        return f"UNCLEAR — the reply does not give one clear answer to \"{pending}\". Ask which number they mean; do not mark it."
    src = "NOVA's exact key" if verified else "the expected answer from the previous turn (not independently checked)"
    shown = str(got.numerator) if got.denominator == 1 else f"{got.numerator}/{got.denominator}"
    if got == want:
        return f"CORRECT — the student answered {shown} to \"{pending}\" ({src}: {expected})."
    return f"INCORRECT — the student answered {shown} to \"{pending}\"; {src}: {expected}. Only their final number is known."


_NO_PICTURE = re.compile(r"\b(?:look at|see) (?:the|this) (?=[a-z])", re.I)


_TEACH_KINDS = {"draw_figure", "plot_function", "draw_groups", "write_lines", "write_table"}


async def _teach(req: TutorRequest, known: set[str], rid: str, done) -> TutorResponse:
    if req.exam and not req.exam.reveal:
        raise ApiError("FORBIDDEN", "Lessons are off while this test is open. Finish the test first.", rid, retryable=False)
    topic = (req.lesson.topic if req.lesson else "") or (req.question or "")[:120]
    lines = [f"LESSON TOPIC: {topic}"]
    st = (req.lesson.state if req.lesson else None) or {}
    if st:
        lines.append("LESSON STATE: " + "; ".join(f"{k}: {v}" for k, v in st.items() if v))
    verdict = lesson_answer_check(st.get("pending_question"), st.get("expected_answer"), req.question or "", st.get("key_verified") == "yes")
    if verdict:
        lines.append("ANSWER CHECK: " + verdict)
    acked = lesson_ack(st, req.question or "", req.exam) if req.lesson and req.lesson.acknowledged else {"verdict": None}
    if acked["verdict"]:
        lines.append(f"ALREADY SHOWN TO THE STUDENT: \"{acked['text']}\" — do not say again whether they were right; continue the teaching from there.")
    if req.history:
        lines.append("HISTORY (this lesson, oldest first):")
        for t in req.history[-10:]:
            lines.append(f"  {'NOVA' if t.role == 'tutor' else 'student'}: {t.text}")
    else:
        lines.append("HISTORY: (the lesson is starting)")
    lines.append(f"STUDENT: {req.question or '(no words)'}")
    reply = await provider.generate(TEACH_INSTRUCTIONS, "\n".join(lines), None, max_tokens=1400, request_id=rid)
    try:
        obj = parse_json_object(reply.text)
    except Exception:
        raise ApiError("INVALID_MODEL_OUTPUT", "NOVA lost its train of thought. Say that again?", rid, retryable=True)
    say = clean_text(obj.get("say"), 600)
    question = clean_text(obj.get("question"), 200)
    if _GIVE_UP.search(req.question or ""):
        # confused / asked for a simpler explanation: this turn TEACHES — no quiz, nothing left pending
        question = ""
        parts = re.split(r"(?<=[.!?])\s+", say)
        while len(parts) > 1 and parts[-1].rstrip().endswith("?"):
            parts.pop()
        say = " ".join(parts)
    if acked["verdict"]:
        # the exact verdict is already on screen: never a second, possibly different, verdict
        sents = re.split(r"(?<=[.!?])\s+", say)
        while sents and _VERDICT_OPENER.search(sents[0]) and len(sents[0]) < 160:
            sents.pop(0)
        say = " ".join(sents)
    if not say and not question:
        raise ApiError("INVALID_MODEL_OUTPUT", "NOVA could not prepare that step. Try again.", rid, retryable=True)
    # the diagram is built by NOVA from the same example the words use (checked); free diagrams only for other kinds
    q_raw = clean_text(obj.get("question"), 200)
    checking = bool(q_raw) and not _GIVE_UP.search(req.question or "")
    words = f"{say} {q_raw}" if checking else say  # the givens may be stated in the question itself
    built, why = lesson_figures.build(obj.get("example"), words, reveal=not checking)
    if why == "rejected" and not checking:
        # the words explain the givens but do not state the result: draw the givens only (the picture never says more than the words)
        built, why = lesson_figures.build(obj.get("example"), words, reveal=False)
    kind = str((obj.get("example") or {}).get("kind") or "").lower() if isinstance(obj.get("example"), dict) else ""
    example = obj.get("example") if isinstance(obj.get("example"), dict) else None
    reveal = bool(built) and "your turn" not in str(built)  # what the drawing really shows: the result, or the givens only
    if built and checking and not lesson_scene.question_matches(q_raw, lesson_scene.scene(kind, example, built, reveal)):
        built, why = None, "rejected"  # the question is about different numbers than the drawing: no mismatched picture
    if built:
        raw = [built]
    elif why == "other":
        raw = [a for a in (obj.get("actions") or []) if isinstance(a, dict) and a.get("type") in _TEACH_KINDS][:1]
        for a in raw:
            a["lesson"] = True
    else:
        raw = []  # no example, or one that did not match its own words: no misleading diagram
    for a in raw:
        a["anchorRegionId"] = "page"  # lesson diagrams belong to the page, never to the student's lines
    actions = await _verify_written(_validate_actions(raw, req, known, None, None))
    shown = any(getattr(a, "type", None) != "speak" for a in actions)
    sc = lesson_scene.scene(kind if built else "other", example, (built if built else {"free": True}) if shown else None, reveal)
    say, _ = lesson_scene.align(say, sc)  # the words agree with what is really on the page (or describe, when nothing is)
    if question:
        question, _ = lesson_scene.align(question, {**sc, "caption": None})  # describe, never caption, inside the question
    if question and question not in say:
        # the student sees exactly the question that is checked: the words' own trailing question(s) give way to it
        sents = re.split(r"(?<=[.!?])\s+", say.strip())
        while sents and sents[-1].rstrip().endswith("?"):
            sents.pop()
        say = " ".join(sents)
    explanation = (say + (" " + question if question and question not in say else "")).strip()
    stage = obj.get("stage") if obj.get("stage") in ("probe", "explain", "check", "respond", "recap") else None
    _DETAIL.set(None)
    _NOTE.set(None)
    res = done(explanation, actions, verified="model", model=settings.model)
    raw_state = obj.get("state") if isinstance(obj.get("state"), dict) else {}
    state = {k: clean_text(raw_state.get(k), 300) for k in ("concept", "example", "pending_question", "expected_answer") if raw_state.get(k)}
    state.pop("key_verified", None)
    if question:
        state["pending_question"] = question
        # the key comes from the drawn example's numbers when the question asks about it (exact); else the model's, marked
        # exact keys only: a calculation named in the question, else the drawn example's quantity — and only when the
        # model's own answer agrees (a disagreement means the question asks for something else: left unverified)
        key = lesson_figures.arithmetic_key(question)
        if not key and built and shown:
            key = lesson_figures.answer_key(obj.get("example"), (raw_state.get("asks") or "").strip())
            said = state.get("expected_answer")
            if key and said:
                from fractions import Fraction
                try:
                    if Fraction(said.replace(" ", "").replace("\u2212", "-")) != Fraction(key):
                        key = None
                except (ValueError, ZeroDivisionError):
                    key = None
        if key:
            state["expected_answer"], state["key_verified"] = key, "yes"
        else:
            state["key_verified"] = "no"
        # a check never shows its answer: drop sentences that state the key (or the drawn example's result) before the question
        hidden = {x for x in (state.get("expected_answer"), lesson_figures.result_of(obj.get("example"))) if x}
        if hidden:
            pats = []
            for x in hidden:
                v = re.escape(x)
                pats.append(r"(=|\bis|\bequals|\bgives|\bmakes|\bget)\s*" + v + r"(?!\d|/\d|\.\d)")
                if "/" in x:  # 5/6 also leaks as "5 of the 6 pieces" / "5 out of 6"
                    n, d = x.split("/", 1)
                    pats.append(rf"\b{re.escape(n)}\s+(?:of|out of)\s+(?:the\s+)?{re.escape(d)}\b")
            leak = re.compile("|".join(pats), re.I)
            parts = re.split(r"(?<=[.!?])\s+", explanation)
            explanation = " ".join(p for p in parts if p.rstrip().endswith("?") or not leak.search(p.replace("\u2212", "-")))
            res.explanation = explanation
    else:
        state.pop("pending_question", None)
        state.pop("expected_answer", None)  # nothing is waiting for an answer: an old question is never re-checked
        state.pop("key_verified", None)
    res.lesson = {"topic": clean_text(obj.get("topic"), 120) or topic, "stage": stage, "question": question, "state": state, "diagram": why}
    return res


async def _ask_model(req: TutorRequest, known: set[str], check: CheckResponse | None, values: list | tuple = ()) -> tuple[str, list[dict], str]:
    rid = str(req.context.requestId)
    reply = await provider.generate(TUTOR_INSTRUCTIONS, _build_prompt(req, known, check), max_tokens=1200 if wants_full_solution(req) else 900, request_id=rid)
    if reply.incomplete:
        raise ApiError("INVALID_MODEL_OUTPUT", "The tutor reply was cut off. Retry.", rid)
    try:
        obj = parse_json_object(reply.text)
    except ValueError:
        raise ApiError("INVALID_MODEL_OUTPUT", "The tutor reply could not be read. Retry.", rid)
    vals = [v for v in values if v]
    say0 = _strip_internal_instructions(clean_text(obj.get("say"), 320))
    nxt0 = _strip_internal_instructions(clean_text(obj.get("next"), 220))
    say, nxt = _hint_text(req, say0, vals), _hint_text(req, nxt0, vals)
    if (say0 or nxt0) and not (say or nxt):
        nxt = _TRY_IT
    elif nxt0 and not nxt:
        nxt = _TRY_IT
    legacy = _strip_internal_instructions(clean_text(obj.get("explanation"), 500))
    explanation = " ".join(x for x in (say, nxt) if x) or _hint_text(req, legacy, vals) or (_TRY_IT if legacy else "")
    _DETAIL.set(_strip_internal_instructions(_hint_text(req, clean_text(obj.get("detail"), 1000), vals)) or None)
    _NOTE.set(say if say and nxt else None)  # the page shows the focused point; the chat also has the next step
    if not explanation:
        raise ApiError("INVALID_MODEL_OUTPUT", "The tutor reply was empty. Retry.", rid)
    actions = obj.get("actions") or []
    explanation, actions = _write_listed(req, explanation, clean_text(obj.get("explanation"), 4000), actions)
    return explanation, actions, settings.model


_WANTS_WRITTEN = re.compile(
    r"\b(write|add|put|give|make|create|list|set|need|want)\b.*\b(questions?|problems?|sums?|exercises?|examples?|formulas?|formulae|identit(?:y|ies)|notes?|steps?)\b",
    re.IGNORECASE | re.DOTALL,
)
_NUMBERED = re.compile(r"^\s*(?:Q\.?\s*)?(\d{1,2})\s*[.):]\s+(\S.*)$")


def _wrap_line(text: str, width: int = 76) -> list[str]:
    out, cur = [], ""
    for word in text.split():
        if cur and len(cur) + 1 + len(word) > width:
            out.append(cur)
            cur = "   " + word  # continuation lines sit under the question text
        else:
            cur = f"{cur} {word}" if cur else word
    if cur:
        out.append(cur)
    return out


def _write_listed(req: TutorRequest, explanation: str, full: str, actions: list) -> tuple[str, list]:
    """The student asked for questions / notes on the page, but the model only listed them in the chat:
    write that numbered list onto the page, so asking NOVA to write something always writes it."""
    if not isinstance(actions, list):
        actions = []
    if any(isinstance(a, dict) and a.get("type") in ("write_lines", "write_table", "draw_figure") for a in actions):
        return explanation, actions
    if req.exam or not _WANTS_WRITTEN.search(req.question or ""):
        return explanation, actions
    items: list[str] = []
    intro: list[str] = []
    for raw in full.splitlines():
        m = _NUMBERED.match(raw)
        if m:
            items.append(f"{m.group(1)}. {m.group(2).strip()}")
        elif raw.strip():
            if items:
                if raw[:1].isspace():
                    items[-1] += " " + raw.strip()  # a wrapped question
            else:
                intro.append(raw.strip())
    if len(items) < 2:
        return explanation, actions
    lines: list[dict] = []
    for it in items:
        for part in _wrap_line(it):
            if len(lines) < 20:
                lines.append({"text": part, "ink": "black"})
    title = "Practice questions" if re.search(r"question|problem|sum|exercise|example", req.question, re.IGNORECASE) else "Notes"
    written = {"type": "write_lines", "anchorRegionId": "page", "title": title, "lines": lines}
    short = (intro[0] if intro else "").rstrip(":").strip()
    return (short[:200] + ". I have written them on your page." if short else "I have written them on your page."), [written, *actions][:MAX_ACTIONS]


def _needs_accepted(req: TutorRequest, need_current: bool) -> None:
    rid = str(req.context.requestId)
    if not req.problem or not req.problem.accepted:
        raise ApiError("AMBIGUOUS", "Select the problem and confirm its reading first.", rid, retryable=False)
    if need_current and req.current and not req.current.accepted:
        raise ApiError("AMBIGUOUS", "Confirm the reading of your current line first.", rid, retryable=False)


def _has_y(text: str) -> bool:
    return bool(re.search(r"[yY]", text))


async def tutor(req: TutorRequest) -> TutorResponse:
    started = time.perf_counter()
    ctx = req.context
    rid = str(ctx.requestId)
    known = _known_regions(req)
    anchor = req.current.regionId if req.current else (req.problem.regionId if req.problem else ctx.regionId)

    def done(explanation: str, actions: list, check=None, verified="none", model=None, clarify=None) -> TutorResponse:
        detail = _DETAIL.get()  # already filtered for the teaching mode in _ask_model
        return TutorResponse(
            context=ctx, explanation=explanation, detail=detail, note=_NOTE.get() if _NOTE.get() and explanation.startswith(_NOTE.get() or "") else None, actions=actions, check=check, verifiedBy=verified, model=model,
            latencyMs=int((time.perf_counter() - started) * 1000), clarify=clarify,
        )

    def lines_action(lines: list[str], title: str, anchor_id: str, verified: bool) -> Any:
        act = _action_adapter.validate_python({"id": f"{rid}:w", "type": "write_lines", "anchorRegionId": anchor_id if anchor_id in known else "page",
                                               "title": title, "lines": [clean_math(x, 80) for x in lines], "inks": ["black"] + ["blue"] * (len(lines) - 1)})
        act.verified = [verified] * len(act.lines)
        return act

    def plot_response(expr: str, lead: str = "") -> TutorResponse:
        try:
            plot = _plot_payload(expr)
        except MathError as e:
            raise ApiError("UNSUPPORTED", f"NOVA can't graph this line: {e.message}", rid, retryable=False)
        act = _action_adapter.validate_python({"id": f"{rid}:0", "type": "plot_function", "anchorRegionId": anchor, "plot": plot.model_dump()})
        return done((lead + " " if lead else "") + _graph_explanation(plot), [act], verified="deterministic")

    # ---- plot: fully deterministic, any equation with x and/or y
    if req.intent == "plot":
        expr = req.plotExpression or (req.current.text if req.current else None) or (req.problem.text if req.problem else None)
        if not expr:
            raise ApiError("INVALID_INPUT", "Write or select an equation like y = x^2 - 4 to graph.", rid, retryable=False)
        return plot_response(expr)

    target = req.current or req.problem

    # ---- live lesson: one bounded reply = teaching words + validated diagram actions + one understanding question
    if req.intent == "teach":
        return await _teach(req, known, rid, done)

    # ---- notation to settle first: never guess a dx, the scope of a square, or what dy/dx means
    if target and req.intent in ("solve", "complete", "check", "hint", "explain", "ask") and not req.exam:
        issue = notation_issue(target.text)
        if issue:
            return done(issue.question, [], verified="none", clarify={"regionId": target.regionId, "kind": issue.kind, "question": issue.question,
                                                                       "options": issue.options, "allowEdit": issue.allow_edit, "template": issue.template})
        de = differential_equation(target.text)
        if de and req.intent in ("solve", "complete"):
            dep, var, rhs = de
            lines = [f"d{dep}/d{var} = {rhs}", f"{dep} = ∫ {rhs} d{var} + C"]
            return done(f"This is a differential equation, not an expression to differentiate: {dep} is the function whose derivative is {rhs}. "
                        f"Its solution is {dep} = ∫ {rhs} d{var} + C (NOVA has not evaluated that integral exactly).",
                        [lines_action(lines, "Differential equation", target.regionId, False)], verified="none")

    # ---- closed problems (∫, d/dx, lim, expressions): exact worked lines from the engine, beside the question
    if target and req.intent in ("solve", "complete") and not req.exam and not looks_arithmetic(target.text):
        ws = await asyncio.to_thread(worked_solution, target.text)
        if ws:
            lines, final, rule = ws
            if req.intent == "complete":
                if len(lines) > 2:
                    return done(f"Next step: {rule}." if rule else "Here is the next step.", [lines_action(lines[:2], "Next step", target.regionId, True)], verified="deterministic")
                # Only 2 lines ([problem, final]): never dump the final answer on Next step — ask the tutor for 1 step.
                step_req = req.model_copy(update={"intent": "hint", "question": "Give ONLY ONE single next step to start solving this. Do NOT state or reveal the final answer."})
                try:
                    expl, raw, model = await _ask_model(step_req, known, None, [final])
                    acts = _validate_actions(raw, step_req, known, None, final)
                    lead = f"Next step ({rule}; model-guided): " if rule else "Model-guided next step (not engine-checked): "
                    return done(lead + expl, acts, verified="model", model=model)
                except ApiError:
                    return done(f"Next step: {rule}." if rule else "Try rewriting the expression into a simpler equivalent form first.", [], verified="none")
            if req.intent == "solve":
                return done(f"Worked out exactly by NOVA's engine{(' — ' + rule) if rule else ''}. Result: {final}.",
                            [lines_action(lines, "Full solution", target.regionId, True)], verified="deterministic")

    # ---- solve: a full, verified answer (value of a "... =" line, or the solution set of an equation/inequality)
    if req.intent == "solve":
        if not target:
            raise ApiError("INVALID_INPUT", "Select the line you want solved.", rid, retryable=False)
        r = await asyncio.to_thread(solve_run, target.text, "auto")
        if r.status != "answered" or not r.answer:
            # not a notation problem (checked above): the engine has no exact method — NOVA's teacher writes the working instead
            req = req.model_copy(update={"intent": "ask", "question": "Show me the full worked solution."})
            explanation, raw, model = await _ask_model(req, known, None, [])
            actions = await _verify_written(_validate_actions(raw, req, known, None, None))
            lead = "NOVA's engine has no exact method for this, so this working is from NOVA's teacher and is not engine-checked. "
            return done(lead + explanation, actions, verified="model", model=model)
        act = _action_adapter.validate_python({"id": f"{rid}:0", "type": "write_equation", "anchorRegionId": target.regionId, "expression": completed_line(target.text, r.answer), "purpose": "completion", "verified": True})
        note = {"solved": "Solved exactly by NOVA's maths engine.", "value": "Worked out exactly.", "simplified": "Simplified exactly.",
                "expanded": "Expanded.", "factorised": "Factorised.", "rearranged": "Rearranged exactly.", "truth": "Checked exactly.", "integral": "Integrated exactly."}.get(r.kind or "", "Worked out exactly.")
        if r.note:
            note += f" ({r.note})"
        return done(note, [act], verified="deterministic")

    # ---- lines ending "=" beyond plain arithmetic: trig values, identities, algebra, calculus
    if target and target.text.rstrip().endswith("=") and not looks_arithmetic(target.text):
        r = await asyncio.to_thread(solve_run, target.text, "finish")
        raw_ans = r.answer if (r.status == "answered" and r.answer and not _RAW_SYMPY.search(r.answer)) else None
        if req.intent == "complete":
            # Never dump a multi-step calculus/series answer as "Next step", and fall back to a 1-step model guide for ∑ / unsupported syntax.
            if not raw_ans or re.search(r"[∫∑]|lim\b|d/d", target.text, re.I):
                step_req = req.model_copy(update={"intent": "hint", "question": "Give ONLY ONE single next step to proceed. Do NOT state or reveal the final answer."})
                try:
                    expl, raw, model = await _ask_model(step_req, known, None, [raw_ans] if raw_ans else [])
                    acts = _validate_actions(raw, step_req, known, None, raw_ans)
                    return done("Model-guided next step (not engine-checked): " + expl, acts, verified="model", model=model)
                except ApiError:
                    return done("Couldn't reach NOVA's tutor for the next step right now. Try Hint or Retry.", [], verified="none")
            act = _action_adapter.validate_python({"id": f"{rid}:0", "type": "write_equation", "anchorRegionId": target.regionId, "expression": completed_line(target.text, raw_ans), "purpose": "completion", "verified": True})
            return done("Here is the finished line, worked out exactly by NOVA.", [act], verified="deterministic")
        if req.intent == "check":
            return done("This line isn't finished yet. Write your answer after '=', then check again.", [], verified="deterministic")
        hidden = raw_ans
        expl, raw, model = await _ask_model(req, known, None, [hidden])
        return done(expl, _validate_actions(raw, req, known, None, hidden), verified="model", model=model)

    # ---- arithmetic lines (3 + 2 =, 12 / 4 = 3, 2^3 = 8)
    if target and looks_arithmetic(target.text):
        ar = check_arith(target.text)
        check = CheckResponse(context=ctx, status=ar.status, message=ar.message, scope="arithmetic_v1")  # type: ignore[arg-type]
        if req.intent in ("check", "complete") and not target.accepted:
            raise ApiError("AMBIGUOUS", "Confirm the reading of the line first.", rid, retryable=False)
        if req.intent == "complete":
            if ar.status == "incomplete" and ar.completed:
                act = _action_adapter.validate_python({"id": f"{rid}:0", "type": "write_equation", "anchorRegionId": target.regionId, "expression": ar.completed, "purpose": "completion", "verified": True})
                return done("Here is the finished line, worked out exactly by NOVA.", [act], check=check, verified="deterministic")
            if ar.status == "correct":
                return done("This line is already correct. Nothing more to complete.", [], check=check, verified="deterministic")
            if ar.status == "unsupported":
                return done(f"NOVA can't complete this safely: {ar.message}", [], check=check, verified="deterministic")
            # incorrect: corrective hint, not the answer
        if req.intent == "check" and ar.status in ("correct", "unsupported", "incomplete"):
            msg = ar.message if ar.status != "incomplete" else "This line isn't finished yet. Work out the value, write it after '=', then check again."
            return done(msg, [], check=check, verified="deterministic")
        try:
            hint_req = req.model_copy(update={"intent": "hint" if req.intent == "complete" else req.intent})
            expl, raw, model = await _ask_model(hint_req, known, check, [ar.value])
            acts = _validate_actions(raw, hint_req, known, None, ar.value)
        except ApiError as e:
            if req.intent not in ("check", "complete"):
                raise
            log.info("arithmetic hint fell back to deterministic text: %s", e.code)
            expl, acts, model = ("Not quite. Work it out again carefully, one step at a time." if ar.status == "incorrect" else ar.message), [], None
        if ar.status == "incorrect" and not any(a.type == "highlight_region" for a in acts):
            hl =_action_adapter.validate_python({"id": f"{rid}:{len(acts)}", "type": "highlight_region", "anchorRegionId": target.regionId, "reason": "Check this answer again"})
            acts = (acts + [hl])[:MAX_ACTIONS]
        return done(expl, acts, check=check, verified="deterministic", model=model)

    # ---- graph equations (contain y): Check / Next step mean "show me the graph"
    if target and _has_y(target.text) and req.intent in ("check", "complete"):
        return plot_response(target.text, "This is an equation of a graph, so here is its graph.")

    check: CheckResponse | None = None
    if req.problem and req.current and req.problem.accepted and req.current.accepted:
        check = run_check(ctx, req.problem.text, req.current.text, True)
        if check.status == "unsupported":
            # beyond linear: compare solution sets exactly (quadratics, trig equations, ...)
            r = await asyncio.to_thread(solve_run, req.problem.text, "compare", req.current.text)
            if r.status in ("equivalent", "different", "solved"):
                msg = {"equivalent": "This line keeps the same solutions as the problem.",
                       "different": "This line has different solutions from the problem, so a step has changed the equation.",
                       "solved": "Solved: this line gives exactly the problem's solutions."}[r.status]
                check = CheckResponse(context=ctx, status=r.status, message=msg, scope="expr_v2")  # type: ignore[arg-type]

    # ---- check: deterministic verdict, model only phrases the why
    if req.intent == "check":
        _needs_accepted(req, need_current=True)
        if not req.current:
            assert req.problem is not None
            try:
                parse_equation(req.problem.text)
                return done("This is the problem line. Write your next step below it, then check that step.", [], verified="deterministic")
            except MathError as e:
                return done(f"NOVA can't check this line: {e.message}", [], verified="deterministic")
        assert check is not None
        actions: list = []
        if check.status == "different":
            actions.append(_action_adapter.validate_python({"id": f"{rid}:0", "type": "highlight_region", "anchorRegionId": req.current.regionId, "reason": "This line changes the solution"}))
        explanation = check.message
        model = None
        if check.status == "different":
            try:
                expl, raw, model = await _ask_model(req, known, check, [_unique_solution(req.problem.text if req.problem else None)])
                explanation = expl
                extra = [a for a in _validate_actions(raw, req, known, _unique_solution(req.problem.text if req.problem else None)) if a.type != "highlight_region"]
                for a in extra[: MAX_ACTIONS - len(actions)]:
                    a.id = f"{rid}:{len(actions)}"
                    actions.append(a)
            except ApiError as e:
                log.info("check explanation fell back to deterministic text: %s", e.code)
        return done(explanation, actions, check=check, verified="deterministic", model=model)

    # ---- complete: explicit one-step completion, validated
    if req.intent == "complete":
        _needs_accepted(req, need_current=True)
        assert req.problem is not None
        base = req.current.text if req.current else req.problem.text
        if check and check.status == "different":
            hint_req = req.model_copy(update={"intent": "hint"})
            try:
                expl, raw, model = await _ask_model(hint_req, known, check, [_unique_solution(req.problem.text)])
                acts = _validate_actions(raw, hint_req, known, _unique_solution(req.problem.text))
            except ApiError:
                expl, acts, model = "This line doesn't match the problem yet, so NOVA won't continue from it. Look again at the step before it.", [], None
            return done("Before continuing: " + expl, acts, check=check, verified="deterministic", model=model)
        if check and check.status == "solved":
            return done("This line is already solved. Nothing more to complete.", [], check=check, verified="deterministic")
        if check and check.status == "unsupported":
            return done(f"NOVA can't complete this safely: {check.message}", [], check=check, verified="deterministic")
        try:
            parse_equation(base)
        except MathError:
            # beyond linear (quadratics, trig, ...): the model proposes one step; NOVA accepts it only if the
            # solution set is provably unchanged, otherwise it falls back to the exact full solution.
            explanation, model = "", None
            try:
                expl, raw, model = await _ask_model(req, known, check)
                explanation = expl
                for item in raw if isinstance(raw, list) else []:
                    if isinstance(item, dict) and item.get("type") == "write_equation":
                        cand = clean_math(item.get("expression"))
                        if cand and _shape_eq(cand) != _shape_eq(base):
                            ok1 = await asyncio.to_thread(solve_run, req.problem.text, "compare", cand)
                            if ok1.status in ("equivalent", "solved"):
                                act = _action_adapter.validate_python({"id": f"{rid}:0", "type": "write_equation", "anchorRegionId": anchor, "expression": cand, "purpose": "completion", "verified": True})
                                return done(explanation, [act], check=check, verified="deterministic", model=model)
            except ApiError as e:
                log.info("non-linear step: model unavailable (%s)", e.code)
            # Keep Next step to one single step: if the model gave a step we couldn't verify, return it labeled as
            # model-guided instead of spoiling the full solution (all roots).
            if explanation:
                return done("Model-guided next step (not engine-checked): " + explanation, [], check=check, verified="model", model=model)
            r = await asyncio.to_thread(solve_run, base, "solve")
            if r.status == "answered" and r.answer:
                return done("NOVA couldn't verify a single step right now. Try finding one valid move (e.g. a factor or root), or tap Full solution.", [], check=check, verified="none", model=model)
            return done(f"NOVA can't take a checked next step from this line: {r.message}", [], check=check, verified="deterministic", model=model)
        proposal: str | None = None
        explanation = ""
        model = None
        try:
            expl, raw, model = await _ask_model(req, known, check)
            explanation = expl
            for item in raw if isinstance(raw, list) else []:
                if isinstance(item, dict) and item.get("type") == "write_equation":
                    cand = clean_math(item.get("expression"))
                    if _valid_completion(req.problem.text, base, cand):
                        proposal = cand
                        break
        except ApiError as e:
            log.info("completion model unavailable (%s); using deterministic step", e.code)
        if proposal is None:
            proposal = next_step(base)
            if proposal is not None and not _valid_completion(req.problem.text, base, proposal):
                proposal = None
            explanation = explanation or "Here is one next step that keeps the same solution."
        if proposal is None:
            return done("This line is already as simple as NOVA can make it in one checked step.", [], check=check, verified="none", model=model)
        act = _action_adapter.validate_python(
            {"id": f"{rid}:0", "type": "write_equation", "anchorRegionId": anchor, "expression": proposal, "purpose": "completion", "verified": True}
        )
        return done(explanation, [act], check=check, verified="deterministic", model=model)

    # ---- "Write this question": the question itself onto the page, nothing solved (no model call)
    if req.problem and _WRITE_QUESTION.search(req.question or ""):
        act = _action_adapter.validate_python({"id": f"{rid}:q", "type": "write_lines", "anchorRegionId": "page", "title": "Question",
                                               "lines": [clean_math(req.problem.text, 80)], "inks": ["black"]})
        act.verified = [True]
        return done("Here is the question on your page. Try the first step yourself.", [act], verified="none")

    # ---- ask / hint / explain: model hint, validated actions
    if not req.problem and not req.current and not req.question.strip():
        raise ApiError("INVALID_INPUT", "Select some work or type a question first.", rid, retryable=False)
    mode = teaching_mode(req)
    answer = None if mode == "solution" else _unique_solution(req.problem.text if req.problem else None)
    exam_value = (_final_value(req.exam.answer) or None) if req.exam and not req.exam.reveal and req.exam.answer else None
    closed = None if mode == "solution" or req.exam else await asyncio.to_thread(engine_value, req.problem.text if req.problem else None)
    explanation, raw, model = await _ask_model(req, known, check, [answer, exam_value, closed])
    actions = await _verify_written(_validate_actions(raw, req, known, answer, exam_value or closed))
    if mode == "solution" and not req.exam:
        actions = _checked_solution(req, actions, rid)
    elif not req.exam and req.intent in ("ask", "hint", "explain"):
        actions = _canvas_teaching(req, actions, rid, explanation)
    return done(explanation, actions, check=check, verified="deterministic" if check else "model", model=model)


_TASK = re.compile(
    r"=|\?|…|\[|·|×|\|[^|]+\||\.\.\.|∪|∩|∈|⊂|⊆|∫|∑|lim|d/d|'|′|\b(derive|show|hence|verify|calculate|compute|find|solve|evaluate|simplify|factori[sz]e|expand|differentiate|derivative|integrate|"
    r"prove|sum|series|sequence|term|AP|GP|vectors?|dot|cross|magnitude|unit|projection|inverse|transpose|adj|adjoint|cofactor|minor|eigen\w*|rank|trace|area|perimeter|volume|surface|radius|diameter|circumference|circle|triangle|square|rectangle|polygon|angle|hypotenuse|pythagoras|sector|arc|chord|tangent|cone|cylinder|sphere|cube|probability|mean|median|mode|variance|matrix|det|log|ln|nCr|nPr|union|intersection)\b",
    re.I,
)


async def solve_any(text: str, problem: str | None, diagram: str | None = None) -> dict | None:
    """Anything the exact engine can't do (functions, calculus, series, sets, ...): NOVA's maths model writes the worked solution."""
    user = ("A picture of the student's DIAGRAM (and the question beside it) is attached: read it carefully.\n" if diagram else "") + f"STUDENT LINE: {text}" + (f"\nPROBLEM THEY ARE WORKING ON: {problem}" if problem and problem != text else "")
    try:
        reply = await provider.generate(SOLVE_ANY_INSTRUCTIONS, user, [diagram] if diagram else None, max_tokens=2500)
        obj = parse_json_object(reply.text)
    except Exception as e:  # never break the page over a bonus answer
        log.warning("solve_any failed: %s", type(e).__name__)
        return None
    steps = [clean_math(x, 60) for x in (obj.get("steps") or []) if isinstance(x, str) and clean_math(x, 60)][:8]
    if not steps:
        return None
    notes = [(clean_math(x, 60) if isinstance(x, str) else "") for x in (obj.get("notes") or [])][: len(steps)]
    notes += [""] * (len(steps) - len(notes))
    keep = [i for i, st in enumerate(steps) if i == 0 or _norm_reading(st) != _norm_reading(steps[i - 1])]  # no repeated lines
    steps, notes = [steps[i] for i in keep], [notes[i] for i in keep]
    notes[-1] = notes[-1] or "answer"
    return {"kind": "solution", "steps": steps, "notes": notes, "moves": [None] * len(steps), "answer": clean_math(obj.get("answer"), 80) or steps[-1], "message": "Solved by NOVA."}


_QUESTION = re.compile(
    r"\?|^\s*[a-zθ](\s*\(\s*\w+\s*\))?\s*=\s*$|^\s*(f|g|h)\s*['′]+.*=\s*\??\s*$|^\s*d\s*[a-z]?\s*/\s*d\s*[a-z].*=\s*\??\s*$"
    r"|^\s*(find|solve|derive|prove|show|simplify|hence|evaluate|differentiate|integrate|factori[sz]e)\b",
    re.I,
)


def _plain_equation(t: str) -> bool:
    """3x + 2 = 10, 7/2 + 3/2 = : maths the exact engine handles on its own, even with a drawing nearby."""
    return bool(re.fullmatch(r"[\d\s.+\-*/^()=xX]+", t)) and "=" in t and bool(re.search(r"\d", t))


async def _answer_question(q: str, problem: str) -> dict:
    """A question written under a problem: solve the problem (exact working with arrows when possible)."""
    target = re.match(r"^\s*([a-zθ])\s*=\s*\??\s*$", q, re.I)
    if target or re.match(r"^\s*(find|solve)\b", q, re.I):
        exact = await _auto_exact(problem, None, True)
        if exact.get("kind") == "solution":
            return exact
    return await solve_any(q, problem) or {"kind": "none"}


_NUMERIC = re.compile(r"^[\d\s.,+\-−*/×÷^()=?]+$")


def is_plain_arithmetic(t: str) -> bool:
    """Digits and operators only ("3 + 2 =", "3 + 2 = ?", "12 ÷ 4 = 3"): the exact engine's job, never the model's."""
    return bool(_NUMERIC.match(t)) and bool(re.search(r"\d", t)) and "=" in t


async def auto(text: str, problem: str | None, auto_answer: bool, diagram: str | None = None) -> dict:
    """Exact maths first; if that can't help and the line is a question, NOVA's maths model solves it."""
    t = re.sub(r"\s+", " ", text).strip()
    if differential_equation(t) or notation_issue(t):
        return {"kind": "none", "message": "Select this line to settle its notation, then choose Hint, Next step or Full solution."}
    if is_plain_arithmetic(t):
        # recognised arithmetic: the deterministic engine finishes or marks it; no second model call
        return await _auto_exact(re.sub(r"\s*\?\s*$", "", t).strip(), None, auto_answer)
    if diagram and auto_answer and (_TASK.search(t) or _QUESTION.search(t)) and not _plain_equation(t):
        # a question next to a drawing (geometry): the exact engine can't see diagrams, the model reads it
        solved = await solve_any(t, problem, diagram)
        if solved:
            return solved
    if problem and auto_answer and _QUESTION.search(t):
        # "x = ?", "x =", "f'(2) = ?", "dy/dx =", "find x", "derive ..." under a problem: answer it from the problem
        return await _answer_question(t, problem)
    res = await _auto_exact(text, problem, auto_answer)
    if res.get("kind") != "none" or not auto_answer or res.get("suggest") == "graph" or not _TASK.search(t):
        return res
    return await solve_any(t, problem, diagram) or res


async def _auto_exact(text: str, problem: str | None, auto_answer: bool) -> dict:
    """What NOVA does by itself with a freshly read line (no model): answer it, mark it, or leave it."""
    t = re.sub(r"\s+", " ", text).strip()
    if t.endswith("="):
        if not auto_answer:
            return {"kind": "none"}
        r = await asyncio.to_thread(solve_run, t, "finish")
        if r.status == "answered" and r.answer and not _RAW_SYMPY.search(r.answer):
            return {"kind": "answer", "answer": r.answer, "message": "Worked out exactly by NOVA."}
        if r.status == "answered" and r.answer and _RAW_SYMPY.search(r.answer):
            return {"kind": "none", "message": "NOVA can't find this in closed form."}
        if r.message and "division by zero" in r.message.lower():
            return {"kind": "answer", "answer": "undefined", "message": "Division by zero is undefined."}  # explicit, not silent
        return {"kind": "none", "message": r.message}
    if "=" not in t:
        return {"kind": "none"}
    if looks_arithmetic(t):
        a = check_arith(t)
        if a.status in ("correct", "incorrect"):
            # wrong: an instant rule-based hint (no model; never the answer itself)
            return {"kind": "mark", "verdict": a.status, "message": a.message if a.status == "correct" else f"Not right yet. {arith_hint(t)}"}
        if a.message and "division by zero" in a.message.lower():
            return {"kind": "mark", "verdict": "incorrect", "message": "Division by zero is undefined, so this can't equal a number."}
        return {"kind": "none", "message": a.message}
    # a working step under an equation problem: same solutions?
    if problem and _shape_eq(problem) != _shape_eq(t):
        r = check_step(problem, t)
        status = r.status
        if status == "unsupported":
            c = await asyncio.to_thread(solve_run, problem, "compare", t)
            status = c.status
        if status in ("equivalent", "solved", "different"):
            msgs = {"equivalent": "Same solutions as the problem.", "solved": "Solved correctly.", "different": "This step changes the solution."}
            return {"kind": "mark", "verdict": status, "message": msgs[status]}
        return {"kind": "none"}
    if _has_y(t) and re.search(r"[xX]", t):
        return {"kind": "none", "suggest": "graph"}  # an equation of a graph: offer to draw it
    # a statement with no unknown to find (sin 30° = 1/2) or an identity (sin²θ + cos²θ = 1)
    r = await asyncio.to_thread(solve_run, t, "solve")
    if r.status == "answered" and (r.kind == "truth" or (r.answer or "").startswith("true for every")):
        ok = (r.answer or "").startswith("true")
        return {"kind": "mark", "verdict": "correct" if ok else "incorrect", "message": "Correct." if ok else "This isn't true."}
    # no exact form (sin x + tan x = 30): solve it numerically, every root, general solution for trig
    if r.status in ("timeout", "unsupported") and auto_answer and t.count("=") == 1:
        nr = await asyncio.to_thread(solve_run, t, "numeric")
        if nr.status == "answered" and nr.answer:
            lhs, _, rhs = t.partition("=")
            var = (re.search(r"[a-zθ]", re.sub(r"sin|cos|tan|sec|cosec|cot|log|ln", "", lhs + rhs)) or ["x"])[0]
            roots = nr.answer.split(" or ")
            steps = [f"f({var}) = {nr.approx} = 0", "no exact algebra form found"]
            notes = ["move everything to one side", "numeric approximation (not a proof)"]
            for root in roots:
                steps.append(root + (" + 2nπ" if nr.note else ""))
                notes.append("where f changes sign" if not nr.note else "repeats every 2π")
            notes[-1] = "approx. root"
            return {"kind": "solution", "steps": steps[:10], "notes": notes[:10], "moves": [None] * min(10, len(steps)), "answer": nr.answer, "message": "Solved numerically by NOVA (approximate — not an algebraic proof)."}
    # an equation to solve (x + 3 = 4): write the whole worked solution
    if r.status == "answered" and r.kind in ("solved", "rearranged") and r.answer:
        if not auto_answer:
            return {"kind": "none", "suggest": "solve"}
        explained = explained_steps(t)
        steps = [e["text"] for e in explained] if explained else []
        notes = [e["note"] for e in explained] if explained else []
        moves = [e["move"] for e in explained] if explained else []
        if not steps:
            fact = await asyncio.to_thread(solve_run, _lhs_minus_rhs(t), "finish")
            if fact.status == "answered" and fact.kind == "factorised" and fact.answer:
                steps.append(f"{fact.answer} = 0")
            elif re.search(r"√|sqrt\s*\(", t, re.I):
                steps.append("isolate √ and square both sides")
                steps.append("check candidate roots in original equation")
            steps.append(r.answer)
            notes = (["isolate radical and square", "discard extraneous roots", "verified solution"] if steps[0].startswith("isolate √") else (["factorise the left side", "each bracket = 0 gives a value of x"] if len(steps) == 2 else ["answer"]))
            moves = [None] * len(steps)
        return {"kind": "solution", "steps": steps[:10], "notes": notes[:10], "moves": moves[:10], "answer": r.answer, "message": "Solved exactly by NOVA." + (f" ({r.note})" if r.note else "")}
    return {"kind": "none"}


def _lhs_minus_rhs(t: str) -> str:
    l, _, r = t.partition("=")
    r = r.strip()
    return f"{l.strip()} =" if r in ("0", "") else f"{l.strip()} - ({r}) ="


async def _verify_written(actions: list) -> list:
    """Every value NOVA writes onto the page is checked exactly; wrong values are corrected before writing."""
    for a in actions:
        if a.type == "write_table":
            r = await asyncio.to_thread(verify_content, "table", {"header": a.header, "rows": a.rows})
            if "rows" in r:
                a.rows = [[c[:40] for c in row] for row in r["rows"]]
                a.verifiedCells, a.corrected, a.unverifiedCells = r["verified"], r["corrected"], r["unverified"]
        elif a.type == "write_lines":
            r = await asyncio.to_thread(verify_content, "lines", {"lines": a.lines})
            if "results" in r:
                fixed, inks = [], []
                for k, (line, res) in enumerate(zip(a.lines, r["results"])):
                    ink = a.inks[k] if k < len(a.inks) else "blue"
                    if res["fixed"]:
                        fixed.append(res["fixed"][:80])
                        a.corrected += 1
                    elif res["ok"] is False:
                        continue  # a false statement with nothing to correct: never write it
                    else:
                        fixed.append(line)
                    inks.append(ink)
                    a.verified.append(res["ok"] is True or bool(res["fixed"]))
                a.lines, a.inks = fixed, inks
    return [a for a in actions if not (a.type == "write_lines" and not a.lines)]


# ------------------------------------------------------------------ question papers


async def analyze_paper_page(req) -> dict:
    """Read one page of a question paper: questions, where they are, and a verified answer key."""
    rid = str(req.requestId)
    image = decode_png(req.png, "png", rid)
    text_lines = "\n".join(f"[{l.id}] {l.text}" for l in req.lines[:250]) or "(no text layer: use bbox)"
    started = time.perf_counter()
    reply = await provider.generate(PAPER_INSTRUCTIONS, f"PAGE {req.pageIndex + 1}\nTEXT_LINES:\n{text_lines}", [image], max_tokens=6000, request_id=rid, effort="low")
    if reply.incomplete:
        raise ApiError("INVALID_MODEL_OUTPUT", "The paper reading was cut off. Retry.", rid)
    try:
        obj = parse_json_object(reply.text)
    except ValueError:
        raise ApiError("INVALID_MODEL_OUTPUT", "NOVA could not read the questions on this page. Retry.", rid)
    known = {l.id for l in req.lines}
    out = []
    for q in (obj.get("questions") or [])[:40]:
        if not isinstance(q, dict) or not clean_text(q.get("text"), 1500):
            continue
        bbox = q.get("bbox") if isinstance(q.get("bbox"), list) and len(q.get("bbox")) == 4 else []
        try:
            bbox = [max(0.0, min(1000.0, float(v))) for v in bbox]
        except (TypeError, ValueError):
            bbox = []
        item = {
            "number": clean_text(q.get("number"), 20) or str(len(out) + 1),
            "text": clean_text(q.get("text"), 1500),
            "lineIds": [str(x) for x in (q.get("lineIds") or []) if str(x) in known][:60],
            "bbox": bbox,
            "kind": q.get("kind") if q.get("kind") in ("mcq", "numeric", "expression", "equation", "proof", "other") else "other",
            "options": [clean_text(o, 120) for o in (q.get("options") or []) if isinstance(o, str)][:8],
            "answer": clean_math(q.get("answer"), 200),
            "check": clean_math(q.get("check"), 200),
        }
        await _verify_answer(item)
        out.append(item)
    return {"pageIndex": req.pageIndex, "questions": out, "latencyMs": int((time.perf_counter() - started) * 1000)}


async def practice(req) -> dict:
    """New practice questions like an example (or on a topic), each with an answer checked by the exact engine."""
    rid = str(req.requestId)
    topic = clean_text(req.topic, 80)
    example = clean_math(req.example, 300)
    if not topic and not example:
        raise ApiError("INVALID_INPUT", "Give a topic or an example question to practise.", rid, retryable=False)
    user = f"COUNT: {req.count}\nTOPIC: {topic or '(same as the example)'}\nEXAMPLE: {example or '(none)'}"
    started = time.perf_counter()
    reply = await provider.generate(PRACTICE_INSTRUCTIONS.format(count=req.count), user, max_tokens=4000, request_id=rid, effort="low")
    if reply.incomplete:
        raise ApiError("INVALID_MODEL_OUTPUT", "The practice set was cut off. Retry.", rid)
    try:
        obj = parse_json_object(reply.text)
    except ValueError:
        raise ApiError("INVALID_MODEL_OUTPUT", "NOVA could not write practice questions. Retry.", rid)
    out = []
    for q in (obj.get("questions") or [])[: req.count]:
        if not isinstance(q, dict):
            continue
        text = clean_text(q.get("text"), 400)
        if not text:
            continue
        item = {
            "number": str(len(out) + 1),
            "text": text,
            "kind": q.get("kind") if q.get("kind") in ("mcq", "numeric", "expression", "equation") else "other",
            "options": [clean_text(o, 120) for o in (q.get("options") or []) if isinstance(o, str)][:6],
            "answer": clean_math(q.get("answer"), 200),
            "check": clean_math(q.get("check"), 200),
        }
        await _verify_answer(item)
        if item["answer"]:
            out.append(item)
    if not out:
        raise ApiError("INVALID_MODEL_OUTPUT", "NOVA could not write practice questions. Retry.", rid)
    return {
        "topic": clean_text(obj.get("topic"), 40) or topic or "Practice",
        "questions": [{k: v for k, v in it.items() if k != "check"} for it in out],
        "latencyMs": int((time.perf_counter() - started) * 1000),
    }


def _final_value(answer: str) -> str:
    """'x = 4' -> '4'; '12 cm²' -> '12'; MCQ labels like '(b) 4' are left alone."""
    a = answer.strip()
    if re.match(r"^\(?[a-dA-D]\)", a):
        return a
    if a.count("=") == 1 and re.match(r"^[a-zθ]\s*=", a):
        a = a.split("=")[-1].strip()
    return re.sub(r"\s*(cm|m|km|kg|g|s|units?|sq\.?\s*units?|°c)[²³]?\s*$", "", a, flags=re.IGNORECASE).strip()


def _option_value(options: list[str], letter: str) -> str | None:
    for o in options:
        m = re.match(r"^\s*\(?([a-dA-D])\)\s*(.+)$", o)
        if m and m.group(1).lower() == letter:
            return m.group(2).strip()
    return None


async def _verify_answer(item: dict) -> None:
    check = item["check"]
    if not check:
        return
    r = await asyncio.to_thread(solve_run, check, "auto")
    if r.status != "answered" or not r.answer:
        return
    engine, model = r.answer, item["answer"]
    if r.kind == "truth" or engine.startswith("true for every"):
        # the check was a statement (2·4 + 3 = 11): true confirms the key, false leaves it unverified
        item["answerVerified"] = engine.startswith("true")
        return
    if item["kind"] == "mcq" or _letter(model):
        letter = _letter(model)
        chosen = _option_value(item["options"], letter) if letter else None
        if chosen and await _same_answer(engine, chosen):
            item["answerVerified"] = True
            return
        for o in item["options"]:  # the engine's value matches a different option: that option is the key
            m = re.match(r"^\s*\(?([a-dA-D])\)\s*(.+)$", o)
            if m and await _same_answer(engine, m.group(2).strip()):
                item.update(answer=f"({m.group(1).lower()})", answerVerified=True, corrected=letter != m.group(1).lower())
                return
        return
    if not model:
        item.update(answer=engine, answerVerified=True, corrected=True)
    elif await _same_answer(engine, model):
        item["answerVerified"] = True
    elif re.search(r"[a-zθ]", model, re.IGNORECASE) and not re.search(r"[a-zθ]", engine, re.IGNORECASE) and not re.match(r"^[a-zθ]\s*=", model):
        # the check line was not the question itself (e.g. a difference that is 0): keep the key, unverified
        return
    else:
        item.update(answer=engine, answerVerified=True, corrected=True)  # the exact engine wins


def _solution_values(ans: str) -> list[str]:
    """'x = 2 or x = 3' -> ['2', '3']; '4' -> ['4']; MCQ letters are not values."""
    a = ans.strip()
    if re.match(r"^\(?[a-dA-D]\)\s*$", a):
        return []
    vals = []
    for p in re.split(r"\s*(?:\bor\b|,|;|\band\b)\s*", a):
        p = p.strip()
        if not p:
            continue
        if "=" in p:
            p = p.split("=")[-1].strip()
        p = _final_value(p)
        if p:
            vals.append(p)
    return vals


async def _same_answer(a: str, b: str) -> bool:
    if _shape_eq(a) == _shape_eq(b):
        return True
    pa, pb = _solution_values(a), _solution_values(b)
    if not pa or len(pa) != len(pb):
        return False
    remaining = list(pb)
    for x in pa:
        hit = None
        for y in remaining:
            if _shape_eq(x) == _shape_eq(y):
                hit = y
                break
            t = await asyncio.to_thread(solve_run, f"{x} = {y}", "solve")
            if t.status == "answered" and (t.answer or "").startswith("true"):
                hit = y
                break
        if hit is None:
            return False
        remaining.remove(hit)
    return True


def _letter(s: str) -> str:
    m = re.findall(r"\(([a-dA-D])\)", s) or re.findall(r"^\s*([a-dA-D])\s*[.)]?\s*$", s)
    return m[0].lower() if m else ""


async def grade(items) -> list[dict]:
    out = []
    for it in items:
        student = (it.student or "").strip()
        if not student:
            out.append({"id": it.id, "verdict": "unanswered"})
            continue
        if it.kind == "mcq" or re.match(r"^\(?[a-dA-D]\)", it.answer.strip()):
            ok = bool(_letter(student)) and _letter(student) == _letter(it.answer)
            out.append({"id": it.id, "verdict": "correct" if ok else "incorrect", "how": "option"})
            continue
        ok = await _same_answer(it.answer, student)
        if not ok and "=" in student:
            # working that ends in the answer: compare the last line's value
            tail = student.splitlines()[-1]
            ok = await _same_answer(it.answer, tail) or await _same_answer(_final_value(it.answer), tail.split("=")[-1].strip())
        out.append({"id": it.id, "verdict": "correct" if ok else "incorrect", "how": "exact"})
    return out


def _shape_eq(t: str) -> str:
    return re.sub(r"\s+", "", t).lower()


def completed_line(text: str, answer: str) -> str:
    """'sin 30° =' + '1/2' -> 'sin 30° = 1/2'; an equation's solution stands on its own line."""
    t = text.rstrip()
    return clean_math(f"{t} {answer}", MAX_EQUATION_CHARS) if t.endswith("=") else clean_math(answer, MAX_EQUATION_CHARS)


def _valid_completion(problem: str, base: str, cand: str) -> bool:
    if not cand or len(cand) > MAX_EQUATION_CHARS:
        return False
    try:
        ps = solution_set(*parse_equation(problem))
        bs = solution_set(*parse_equation(base))
        cs = solution_set(*parse_equation(cand))
    except MathError:
        return False
    if re.sub(r"\s+", "", cand) == re.sub(r"\s+", "", base):
        return False
    return ps == cs == bs
