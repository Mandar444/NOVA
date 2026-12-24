"""Focused regression tests for P0 calculus/algebra guards, normalization, and Next step."""

from __future__ import annotations

import asyncio

from app import services
from app.maths.solve import run as solve_run, tokenize
from app.maths.worked import is_power_integrand, worked_solution
from app.schemas.models import RequestContext, TutorRequest


def _ctx() -> RequestContext:
    return RequestContext(
        requestId="00000000-0000-0000-0000-000000000099",
        pageId="p1",
        contentRevision=1,
        regionId="r1",
        sourceHash="h1",
        selectionRevision=1,
        interpretationRevision=1,
    )


def test_lim_paren_ocr_normalization():
    toks = tokenize("lim_(x→0) (sin(x) - x)/(x^3)")
    assert toks[:4] == [("fn", "lim"), ("var", "x"), ("to", "to"), ("num", "0")]
    r = solve_run("lim_(x→0) (sin(x) - x)/(x^3) =", "finish")
    assert r.status == "answered"
    assert r.answer == "-1/6"


def test_unevaluated_definite_integral_never_leaks_sympy():
    r = solve_run("∫_0^(π/2) ln(sin x) dx =", "finish")
    assert r.status != "answered" or "Integral(" not in (r.answer or "")
    auto = asyncio.run(services._auto_exact("∫_0^(π/2) ln(sin x) dx =", None, True))
    assert not (auto.get("kind") == "answer" and "Integral(" in str(auto.get("answer")))


def test_power_rule_gated_on_integrand():
    assert is_power_integrand("x^2", "x") is True
    assert is_power_integrand("ln(sin x)", "x") is False
    assert is_power_integrand("sin(x)", "x") is False
    title, rules = services.topic_rules("∫_0^(π/2) ln(sin x) dx =")
    assert "power rule" not in title.lower()
    assert not any("xⁿ⁺¹" in r for r in rules)


def test_indeterminate_limit_does_not_claim_direct_substitution():
    ws = worked_solution("lim_(x→0) (sin(x) - x)/(x^3) =")
    assert ws is not None
    lines, final, rule = ws
    assert final == "-1/6"
    assert "substitute the limit value" not in rule.lower()
    assert "0/0" in rule or "indeterminate" in rule.lower()


def test_definite_integral_includes_substitution_step():
    ws = worked_solution("∫_0^1 x^2 dx =")
    assert ws is not None
    lines, final, rule = ws
    assert final == "1/3"
    assert any("1" in ln and "0" in ln and "-" in ln for ln in lines[1:-1])
    assert "power" in rule.lower() or "xⁿ⁺¹" in rule


def test_quadratic_card_gated_strictly_on_degree_2():
    t_quad, _ = services.topic_rules("x^2 - 5x + 6 = 0")
    assert t_quad == "Quadratic equations"
    t_cubic, r_cubic = services.topic_rules("x^3 - 6x^2 + 11x - 6 = 0")
    assert t_cubic != "Quadratic equations"
    assert not any("4ac" in r for r in r_cubic)


def test_next_step_on_limit_does_not_dump_final_answer(monkeypatch):
    class FakeProvider:
        async def generate(self, *args, **kwargs):
            class Reply:
                text = '{"explanation":"Expand sin(x) as x - x^3/6 + ... and substitute.","actions":[]}'
                incomplete = False
                latency_ms = 12
            return Reply()

    monkeypatch.setattr(services, "provider", FakeProvider())
    req = TutorRequest(
        context=_ctx(),
        intent="complete",
        question="",
        problem={"regionId": "r1", "text": "lim_(x→0) (sin(x) - x)/(x^3) =", "accepted": True},
        regionIds=["r1"],
    )
    resp = asyncio.run(services.tutor(req))
    assert resp.verifiedBy == "model"
    assert "Here is the finished line" not in resp.explanation
    assert "-1/6" not in resp.explanation


def test_next_step_on_sum_falls_back_to_model_not_error(monkeypatch):
    class FakeProvider:
        async def generate(self, *args, **kwargs):
            class Reply:
                text = '{"explanation":"Identify the first term a = 1 and common ratio r = 1/2.","actions":[]}'
                incomplete = False
                latency_ms = 10
            return Reply()

    monkeypatch.setattr(services, "provider", FakeProvider())
    req = TutorRequest(
        context=_ctx(),
        intent="complete",
        question="",
        problem={"regionId": "r1", "text": "∑_(n=0)^∞ (1)/(2^n) =", "accepted": True},
        regionIds=["r1"],
    )
    resp = asyncio.run(services.tutor(req))
    assert "not supported" not in resp.explanation.lower()
    assert resp.verifiedBy == "model"


def test_next_step_on_cubic_never_dumps_all_roots(monkeypatch):
    class FakeProvider:
        async def generate(self, *args, **kwargs):
            class Reply:
                text = '{"explanation":"Test rational roots from the factors of 6 (±1, ±2, ±3, ±6).","actions":[]}'
                incomplete = False
                latency_ms = 11
            return Reply()

    monkeypatch.setattr(services, "provider", FakeProvider())
    req = TutorRequest(
        context=_ctx(),
        intent="complete",
        question="",
        problem={"regionId": "r1", "text": "x^3 - 6x^2 + 11x - 6 = 0", "accepted": True},
        regionIds=["r1"],
    )
    resp = asyncio.run(services.tutor(req))
    assert "exact solution" not in resp.explanation.lower()
    assert resp.actions == []
    assert resp.verifiedBy == "model"


def test_radical_solution_includes_squaring_and_extraneous_check():
    auto = asyncio.run(services._auto_exact("√(x^2+5)+x=5", None, True))
    assert auto["kind"] == "solution"
    assert auto["answer"] == "x = 2"
    assert any("square" in s.lower() for s in auto["steps"])
    assert any("check" in s.lower() for s in auto["steps"])


def test_cubic_solution_includes_factoring_step():
    # Warm the subprocess pool once so the first call doesn't pay cold import time
    solve_run("1 + 1 =", "finish")
    auto = asyncio.run(services._auto_exact("x^3 - 6x^2 + 11x - 6 = 0", None, True))
    assert auto["kind"] == "solution"
    assert auto["answer"] == "x = 1 or x = 2 or x = 3"
    assert any("(x - 1)(x - 2)(x - 3)" in s for s in auto["steps"])
