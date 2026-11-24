"""Lesson diagrams built by code from the SAME structured example the explanation uses.

The model describes its example as data ({"kind": "slope", "rise": 6, "run": 2}); NOVA checks the relationships and the
numbers the student will hear, then draws it. A diagram that does not match (or is not supported) is not drawn.
"""

from __future__ import annotations

import re
from fractions import Fraction


def _num(v) -> Fraction | None:
    try:
        f = Fraction(str(v).strip())
    except (ValueError, ZeroDivisionError):
        return None
    return f if abs(f) <= 1000 else None


def _fmt(f: Fraction) -> str:
    return str(f.numerator) if f.denominator == 1 else f"{f.numerator}/{f.denominator}"


def _mentions(say: str, *nums: Fraction) -> bool:
    """The explanation must talk about the same numbers the diagram shows (as digits, e.g. "6" and "2")."""
    found = set(re.findall(r"\d+(?:\.\d+)?(?:/\d+)?", say))
    return all(_fmt(n) in found or str(float(n)).rstrip("0").rstrip(".") in found for n in nums)


def _slope(ex: dict, say: str, reveal: bool = True):
    rise, run = _num(ex.get("rise")), _num(ex.get("run"))
    if rise is None or run is None or run == 0 or rise == 0 or not _mentions(say, abs(rise), abs(run)):
        return None
    s = rise / run
    up = "up" if rise > 0 else "down"
    w, h = float(abs(run)), float(rise)
    return {"type": "draw_figure", "anchorRegionId": "page",
            "title": f"slope = rise ÷ run = {_fmt(rise)}/{_fmt(abs(run))} = {_fmt(s)}" if reveal else "slope = rise ÷ run = your turn",
            "points": {"O": [0, 0], "R": [w, 0], "T": [w, h]},
            "segments": [["O", "T"]],  # the sloped line whose slope is measured
            "dashed": [["O", "R"], ["R", "T"]],  # the step that measures it
            "sideLabels": [{"between": ["O", "R"], "text": f"{_fmt(abs(run))} across"},
                           {"between": ["R", "T"], "text": f"{_fmt(abs(rise))} {up}"}],
            "hideNames": True}


def _fraction(ex: dict, say: str, reveal: bool = True):
    parts, shaded = _num(ex.get("parts")), _num(ex.get("shaded"))
    if parts is None or shaded is None or parts.denominator != 1 or shaded.denominator != 1 or not 2 <= parts <= 12 or not 0 <= shaded <= parts:
        return None
    if not _mentions(say, parts) and f"{_fmt(shaded)}/{_fmt(parts)}" not in say:
        return None
    n, k = int(parts), int(shaded)
    pts = {}
    for i in range(n + 1):
        pts[f"B{i}"] = [i, 0]
        pts[f"U{i}"] = [i, 1]
    segs = [["B0", f"B{n}"], ["U0", f"U{n}"]] + [[f"B{i}", f"U{i}"] for i in range(n + 1)]
    hatch = [[f"B{i}", f"U{i + 1}"] for i in range(k)]  # each shaded part is hatched
    return {"type": "draw_figure", "anchorRegionId": "page", "title": f"{k} of {n} equal parts = {k}/{n}" if reveal else f"a whole in {n} equal parts",
            "points": pts, "segments": segs, "dashed": hatch, "hideNames": True}


def _groups(ex: dict, say: str, reveal: bool = True):
    g, each = _num(ex.get("groups")), _num(ex.get("each"))
    if g is None or each is None or g.denominator != 1 or each.denominator != 1 or not 2 <= g <= 4 or not 1 <= each <= 8 or not _mentions(say, g, each):
        return None
    return {"type": "draw_groups", "anchorRegionId": "page", "groups": ["●" * int(each)] * int(g), "caption": f"{int(g)} groups of {int(each)}" + (f" = {int(g * each)}" if reveal else " = your turn")}


def _area(ex: dict, say: str, reveal: bool = True):
    expr = str(ex.get("expression") or "").strip()
    a, b = _num(ex.get("from")), _num(ex.get("to"))
    if not expr or a is None or b is None or a >= b or not _mentions(say, a, b):
        return None
    lo, hi = float(a), float(b)
    pad = max(1.0, (hi - lo) * 0.5)
    return {"type": "plot_function", "anchorRegionId": "page", "expression": expr, "xMin": lo - pad, "xMax": hi + pad, "shadeFrom": lo, "shadeTo": hi}


def _tree(ex: dict, say: str, reveal: bool = True):
    br = ex.get("branches")
    if not isinstance(br, list) or not 2 <= len(br) <= 4:
        return None
    names, probs = [], []
    for item in br:
        if not isinstance(item, (list, tuple)) or len(item) != 2:
            return None
        name = re.sub(r"[^A-Za-z0-9]", "", str(item[0]))[:4]
        p = _num(item[1])
        if not name or p is None or not 0 < p <= 1 or name in names:
            return None
        names.append(name)
        probs.append(p)
    if sum(probs) != 1:
        return None  # the branches of one choice must add up to 1
    n = len(names)
    pts = {"Go": [0, (n - 1)]}
    for i, nm in enumerate(names):
        pts[nm] = [3, 2 * (n - 1 - i)]
    return {"type": "draw_figure", "anchorRegionId": "page", "title": "probability tree",
            "points": pts, "segments": [], "arrows": [["Go", nm] for nm in names],
            "sideLabels": [{"between": ["Go", nm], "text": _fmt(p)} for nm, p in zip(names, probs)]}


def _bar(prefix: str, parts: int, shaded: int, y: float, pts: dict, segs: list, hatch: list):
    for i in range(parts + 1):
        pts[f"{prefix}{i}"] = [i, y]
        pts[f"{prefix}{i}t"] = [i, y + 1]
    segs += [[f"{prefix}0", f"{prefix}{parts}"], [f"{prefix}0t", f"{prefix}{parts}t"]] + [[f"{prefix}{i}", f"{prefix}{i}t"] for i in range(parts + 1)]
    hatch += [[f"{prefix}{i}", f"{prefix}{i + 1}t"] for i in range(shaded)]


def _fraction_add(ex: dict, say: str, reveal: bool = True):
    a, b = _num(ex.get("a")), _num(ex.get("b"))
    if a is None or b is None or not 0 < a <= 1 or not 0 < b <= 1 or a + b > 2:
        return None
    total = a + b
    from math import lcm
    d = lcm(a.denominator, b.denominator)
    if d > 12 or (reveal and _fmt(total) not in say):
        return None  # a worked explanation must state the result the picture shows
    ka, kb = int(a * d), int(b * d)
    pts, segs, hatch = {}, [], []
    _bar("A", d, ka, 4.4, pts, segs, hatch)
    _bar("B", d, kb, 2.2, pts, segs, hatch)
    _bar("S", d, min(d, ka + kb) if reveal else 0, 0, pts, segs, hatch)
    return {"type": "draw_figure", "anchorRegionId": "page", "title": f"{_fmt(a)} + {_fmt(b)} = {ka}/{d} + {kb}/{d} = {_fmt(total)}" if reveal else f"{_fmt(a)} + {_fmt(b)} = your turn",
            "points": pts, "segments": segs, "dashed": hatch,
            "sideLabels": [{"between": ["A0t", f"A{d}t"], "text": f"{_fmt(a)} = {ka}/{d}"},
                           {"between": ["B0t", f"B{d}t"], "text": f"{_fmt(b)} = {kb}/{d}"},
                           {"between": ["S0", f"S{d}"], "text": (f"together {ka + kb}/{d}" + (f" = {_fmt(total)}" if _fmt(total) != f"{ka + kb}/{d}" else "")) if reveal else "together = your turn"}],
            "hideNames": True}


# what each kind really draws (so the words can only point at things that exist)
DRAWS = {"slope": {"line", "dashed"}, "fraction": {"dashed", "bar"}, "fraction_add": {"dashed", "bar"}, "groups": {"group"},
         "area": {"curve", "shading", "graph"}, "tree": {"arrow"}}


def unsupported_claims(say: str, drawn: set[str]) -> str:
    """Drop sentences that point at a visual the diagram does not contain (e.g. "the dashed tangent" with no tangent)."""
    import re as _re
    words = {"curve": "curve", "tangent": "tangent", "dashed": "dashed", "dotted": "dashed", "shaded": "shading", "shading": "shading", "arrow": "arrow"}
    out = []
    for sent in _re.split(r"(?<=[.!?])\s+", say.strip()):
        points_at = _re.search(r"\b(see|look|shown|show|drawn|draw|diagram|picture|figure|here|this)\b", sent, _re.I)
        missing = [k for k, need in words.items() if _re.search(r"\b" + k, sent, _re.I) and need not in drawn]
        if points_at and missing:
            continue
        out.append(sent)
    return " ".join(out).strip()


BUILDERS = {"fraction_add": _fraction_add, "slope": _slope, "fraction": _fraction, "groups": _groups, "area": _area, "tree": _tree}


def build(example: object, say: str, reveal: bool = True) -> tuple[dict | None, str]:
    """(diagram action or None, why). reveal=False during an understanding check: givens only, the result is withheld.
    Unknown kinds → (None, "other") so free diagrams may be considered."""
    if not isinstance(example, dict):
        return None, "none"
    kind = str(example.get("kind") or "").lower()
    if kind not in BUILDERS:
        return None, "other"
    act = BUILDERS[kind](example, say or "", reveal)
    return act, ("ok" if act else "rejected")


_EXPR = re.compile(r"(?<![\d/.])(-?\d+(?:/\d+)?)\s*([÷×*+\u2212-]|\bdivided by\b|\btimes\b|\bplus\b|\bminus\b)\s*(-?\d+(?:/\d+)?)(?![\d/.])", re.I)


def arithmetic_key(question: str) -> str | None:
    """A question that names one calculation ("what is 6 ÷ 2?", "3/6 + 2/6?") has that calculation's exact answer."""
    found = _EXPR.findall(question or "")
    if len(found) != 1:
        return None
    a, op, b = found[0]
    x, y = _num(a), _num(b)
    op = op.lower()
    if x is None or y is None:
        return None
    if op in ("÷", "divided by"):
        return _fmt(x / y) if y else None
    if op in ("×", "*", "times"):
        return _fmt(x * y)
    if op in ("+", "plus"):
        return _fmt(x + y)
    return _fmt(x - y)


def result_of(example: object) -> str | None:
    """The quantity the drawn example works out (slope, fraction, sum, total) — exact, from its validated numbers."""
    kind = str(example.get("kind") or "").lower() if isinstance(example, dict) else ""
    return answer_key(example, {"slope": "slope", "fraction": "fraction", "fraction_add": "sum", "groups": "total"}.get(kind))


def answer_key(example: object, asks: str | None) -> str | None:
    """The exact answer to a question ABOUT the drawn example, computed from its validated numbers (exact arithmetic) —
    only when the question asks for the quantity the example defines. None otherwise."""
    if not isinstance(example, dict) or not asks:
        return None
    kind, asks = str(example.get("kind") or "").lower(), asks.lower()
    if kind == "slope" and asks in ("slope", "gradient"):
        rise, run = _num(example.get("rise")), _num(example.get("run"))
        return _fmt(rise / run) if rise is not None and run else None
    if kind == "fraction" and asks in ("fraction", "shaded"):
        p, k = _num(example.get("parts")), _num(example.get("shaded"))
        return _fmt(k / p) if p and k is not None else None
    if kind == "fraction_add" and asks in ("sum", "total", "result", "fraction", "shaded"):
        a, b = _num(example.get("a")), _num(example.get("b"))
        return _fmt(a + b) if a is not None and b is not None else None
    if kind == "groups" and asks in ("total", "product"):
        g, e = _num(example.get("groups")), _num(example.get("each"))
        return _fmt(g * e) if g is not None and e is not None else None
    return None
