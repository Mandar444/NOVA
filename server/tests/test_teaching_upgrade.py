"""Regression tests for NOVA's adaptive AI teacher upgrade (Tests A–H)."""

from __future__ import annotations

import asyncio

from app import services
from app.maths.notation import notation_issue
from app.maths.solve import run as solve_run, verify_equation_root, verify_indefinite_integral
from app.schemas.models import Reading, RequestContext, Turn, TutorRequest


def _ctx(rid: str = "00000000-0000-0000-0000-000000000301") -> RequestContext:
    return RequestContext(
        requestId=rid, pageId="p1", contentRevision=1, regionId="r1",
        sourceHash="h1", selectionRevision=1, interpretationRevision=1,
    )


def test_e_integration_accuracy_and_differentiation_verification():
    r = solve_run("∫(sin(x) − sin²(x)) dx =", "finish")
    assert r.status == "answered"
    assert r.answer == "-cos x - x/2 + (sin 2x)/4 + C"
    assert verify_indefinite_integral("∫(sin(x) − sin²(x)) dx", r.answer) is True
    # Wrong antiderivative must be rejected by differentiation
    assert verify_indefinite_integral("∫(sin(x) − sin²(x)) dx", "-cos x - x/2 + C") is False


def test_d_ambiguous_trig_denominator_requests_clarification():
    issue = notation_issue("1/tan yπ/2")
    assert issue is not None
    assert issue.kind == "trig_scope"
    assert len(issue.options) == 2
    assert any("tan(yπ/2)" in o["label"] for o in issue.options)
    # Standard textbook limit must NOT trigger trig ambiguity
    assert notation_issue("lim x→0 sin x / x =") is None
    # Tutor must return clarify and NO final answer
    req = TutorRequest(
        context=_ctx(),
        intent="solve",
        problem=Reading(regionId="r1", text="1/tan yπ/2", accepted=True),
        regionIds=["r1"],
    )
    resp = asyncio.run(services.tutor(req))
    assert resp.clarify is not None
    assert resp.actions == []


def test_a_beginner_context_and_level_prompt():
    req = TutorRequest(
        context=_ctx(),
        intent="ask",
        question="What does x mean?",
        problem=Reading(regionId="r1", text="3x + 2 = 18", accepted=True),
        regionIds=["r1"],
        level="beginner",
        teachMode="learn",
    )
    prompt = services._build_prompt(req, {"r1"}, None)
    assert "STUDENT LEVEL: beginner" in prompt
    assert "3x + 2 = 18" in prompt
    assert "LEARN TOGETHER MODE" in prompt


def test_b_repeated_confusion_switches_approach():
    req = TutorRequest(
        context=_ctx(),
        intent="explain",
        question="I still don't understand.",
        problem=Reading(regionId="r1", text="3x + 2 = 18", accepted=True),
        history=[Turn(role="tutor", text="Subtract 2 from both sides.")],
        regionIds=["r1"],
    )
    prompt = services._build_prompt(req, {"r1"}, None)
    assert "DO NOT repeat the previous explanation" in prompt
    assert "DIFFERENT approach" in prompt


def test_c_step_context_preserved():
    req = TutorRequest(
        context=_ctx(),
        intent="explain",
        question="Why divide by 3?",
        problem=Reading(regionId="r1", text="3x + 2 = 18", accepted=True),
        current=Reading(regionId="r2", text="3x = 16", accepted=True),
        regionIds=["r1", "r2"],
    )
    prompt = services._build_prompt(req, {"r1", "r2"}, None)
    assert "3x = 16" in prompt
    assert "Why divide by 3?" in prompt


def test_f_multilingual_hindi_and_hinglish_detection():
    req_hi = TutorRequest(
        context=_ctx(), intent="explain", question="Mujhe ye step Hindi mein samjhao.",
        problem=Reading(regionId="r1", text="3x = 16", accepted=True), regionIds=["r1"],
    )
    assert services._effective_language(req_hi) == "hi"
    assert "LANGUAGE: Hindi" in services._build_prompt(req_hi, {"r1"}, None)

    req_hing = TutorRequest(
        context=_ctx(), intent="explain", question="Mujhe integration samajh nahi aaya.",
        problem=Reading(regionId="r1", text="∫ 2x dx", accepted=True), regionIds=["r1"],
    )
    assert services._effective_language(req_hing) == "hinglish"


def test_g_equation_root_verification_and_wrong_guess_prompt():
    assert verify_equation_root("3x + 2 = 18", "x = 16/3") is True
    assert verify_equation_root("3x + 2 = 18", "x = 5") is False
    req = TutorRequest(
        context=_ctx(), intent="ask", question="I think the answer is 5.",
        problem=Reading(regionId="r1", text="3x + 2 = 18", accepted=True), regionIds=["r1"],
    )
    assert "STUDENT ATTEMPT" in services._build_prompt(req, {"r1"}, None)


def test_h_resume_original_problem_prompt():
    req = TutorRequest(
        context=_ctx(), intent="ask", question="Okay, continue.",
        problem=Reading(regionId="r1", text="∫ 2x dx", accepted=True),
        history=[
            Turn(role="student", text="What is a function?"),
            Turn(role="tutor", text="Think of a function like a machine taking an input."),
        ],
        regionIds=["r1"],
    )
    assert "RESUME LESSON" in services._build_prompt(req, {"r1"}, None)
    assert "∫ 2x dx" in services._build_prompt(req, {"r1"}, None)


def test_internal_instructions_are_stripped():
    raw = "Ask student to confirm the denominator first.\nLet's subtract 2 from both sides."
    cleaned = services._strip_internal_instructions(raw)
    assert cleaned is not None
    assert "ask student to" not in cleaned.lower()
    assert "subtract 2" in cleaned
