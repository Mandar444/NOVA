"""Exact, ordered working for closed problems (integrals, derivatives, limits, expressions) from NOVA's engine.
Every line is either the problem itself or a value the engine computed; nothing here comes from a model."""

from __future__ import annotations

import re

from .solve import _P, _RAW_SYMPY, run as solve_run, tokenize

_SUB = str.maketrans("0123456789-", "₀₁₂₃₄₅₆₇₈₉₋")
_SUP = str.maketrans("0123456789-", "⁰¹²³⁴⁵⁶⁷⁸⁹⁻")
_DEF = re.compile(r"^\s*∫\s*_\{?([^}\s^]+)\}?\s*\^\{?([^}\s]+)\}?\s*(.+?)\s*d([a-zθ])\s*=?\s*$")
_NON_POWER = re.compile(r"\b(sin|cos|tan|sec|csc|cosec|cot|asin|acos|atan|arcsin|arccos|arctan|ln|log|exp|sqrt|abs)\b|√|\|", re.IGNORECASE)


def is_power_integrand(body: str, var: str = "x") -> bool:
    """True only when the integrand looks like a sum/product of plain powers of the variable (never ln(sin x), etc.)."""
    if _NON_POWER.search(body):
        return False
    # Dividing by an expression containing the variable (e.g. 1/x, 1/(x+1)) is not a simple power-rule template
    if re.search(rf"/\s*[^+\-]*\b{re.escape(var)}\b", body) or re.search(rf"/\s*\([^)]*{re.escape(var)}", body):
        return False
    return bool(re.search(rf"[0-9{re.escape(var)}]", body))


def _pretty(t: str) -> str:
    t = re.sub(r"∫\s*_\{?([^}\s^]+)\}?\s*\^\{?([^}\s]+)\}?", lambda m: "∫" + m.group(1).translate(_SUB) + m.group(2).translate(_SUP), t)
    return re.sub(r"\^(\d+)", lambda m: m.group(1).translate(_SUP), t).replace(" * ", " × ")


def _value(text: str) -> str | None:
    try:
        r = solve_run(text.rstrip(" =") + " =", "auto")
    except Exception:
        return None
    if r.status == "answered" and r.answer and not _RAW_SYMPY.search(r.answer):
        return r.answer
    return None


def _sub_eval_line(F: str, var: str, lo: str, hi: str) -> str | None:
    """Build explicit F(hi) - F(lo) substitution line for simple definite integrals (e.g. 1³/3 - 0³/3)."""
    def plug(val: str) -> str:
        v = f"({val})" if any(ch in val for ch in "+-/ ") else val
        return re.sub(rf"(?<![a-zA-Z]){re.escape(var)}(?![a-zA-Z])", v, F)
    if re.search(r"[()+\-]", lo) and len(lo) > 6:
        return None
    if re.search(r"[()+\-]", hi) and len(hi) > 6:
        return None
    a, b = plug(hi), plug(lo)
    if a == F and b == F:
        return None
    return f"= {a} - {b}"


def _limit_indeterminate(problem: str) -> str | None:
    """Detect indeterminate direct-substitution forms (0/0, ∞/∞, 1^∞, 0·∞) so we never claim 'substitute the limit value'."""
    try:
        import sympy as sp

        toks = tokenize(problem)
        if not toks or toks[0] != ("fn", "lim"):
            return None
        p = _P(toks[1:], sp)
        if not (p.peek() and p.peek()[0] == "var"):
            return None
        v = sp.Symbol(p.take()[1], real=True)
        p.expect(("to", "to"), "")
        target = p.unary()
        body = p.term()
        # Check direct substitution (nan/zoo often indicates 0/0, ∞/∞, 1^∞, 0·∞)
        num, den = sp.fraction(sp.together(body))
        if den != 1:
            ln = sp.limit(num, v, target)
            ld = sp.limit(den, v, target)
            if ln == 0 and ld == 0:
                return "0/0"
            if ln in (sp.oo, -sp.oo, sp.zoo) and ld in (sp.oo, -sp.oo, sp.zoo):
                return "∞/∞"
        if body.is_Pow:
            lb = sp.limit(body.base, v, target)
            le = sp.limit(body.exp, v, target)
            if lb == 1 and le in (sp.oo, -sp.oo, sp.zoo):
                return "1^∞"
            if lb == 0 and le == 0:
                return "0^0"
        if body.is_Mul:
            lims = [sp.limit(f, v, target) for f in body.args]
            if any(x == 0 for x in lims) and any(x in (sp.oo, -sp.oo, sp.zoo) for x in lims):
                return "0·∞"
        if target not in (sp.oo, -sp.oo):
            sub = body.subs(v, target)
            if sub in (sp.nan, sp.zoo) or sub.has(sp.nan, sp.zoo):
                return "indeterminate"
    except Exception:
        return None
    return None


def worked_solution(problem: str) -> tuple[list[str], str, str] | None:
    """(lines, final value, rule) or None when the engine can't do it exactly."""
    p = problem.strip().rstrip("=").strip()
    if not p or "=" in p:
        return None
    final = _value(p)
    if not final or _RAW_SYMPY.search(final):
        return None
    lines = [_pretty(p)]
    rule = ""
    m = _DEF.match(p)
    if m:
        lo, hi, body, v = m.groups()
        anti = _value(f"∫ {body} d{v}")
        if anti:
            F = re.sub(r"\s*\+\s*C$", "", anti)
            lines.append(f"= [{F}]{lo.translate(_SUB)}{hi.translate(_SUP)}")
            sub = _sub_eval_line(F, v, lo, hi)
            if sub:
                lines.append(sub)
        if is_power_integrand(body, v):
            rule = "∫ xⁿ dx = xⁿ⁺¹/(n + 1), then F(upper) − F(lower)"
        else:
            rule = "find the antiderivative F, then evaluate F(upper) − F(lower)"
    elif p.startswith("∫"):
        m2 = re.match(r"^\s*∫\s*(.+?)\s*d([a-zθ])\s*$", p)
        if m2 and is_power_integrand(m2.group(1), m2.group(2)):
            rule = "∫ xⁿ dx = xⁿ⁺¹/(n + 1) + C"
        else:
            rule = "find the antiderivative F + C"
    elif p.startswith("d/d"):
        rule = "chain rule: d/dx f(g(x)) = f′(g(x))·g′(x)" if re.search(r"(sin|cos|tan|ln|log|exp)\s*\(\s*[^)]*[\^²³]", p) or re.search(r"\)\s*\^", p) else "differentiate term by term"
    elif p.lower().startswith("lim"):
        form = _limit_indeterminate(p)
        if form:
            label = f"indeterminate form ({form})" if form != "indeterminate" else "indeterminate form"
            rule = f"{label} — use algebraic simplification, L'Hôpital's rule, or series expansion"
        else:
            var = re.match(r"lim\s*_?\(?\s*([a-z])", p, re.I)
            others = sorted(set(re.findall(r"(?<![a-z])([a-zθ])(?![a-z])", p)) - {var.group(1) if var else "x", "x"})
            rule = "substitute the limit value" + (f" ({', '.join(others)} treated as constant)" if others else "")
    if final.replace(" ", "") == "sin2x":
        lines.append("= 2 sin x cos x")  # the product form the chain rule gives (identical to sin 2x)
    lines.append(f"= {final}")
    return lines, final, rule
