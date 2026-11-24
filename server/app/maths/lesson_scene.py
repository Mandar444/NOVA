"""What a lesson diagram really shows — and keeping the words true to it.

The rendered diagram is the source of truth: its objects (nouns), the numbers printed on it and how its bars are
partitioned. A sentence that points at the page must agree with that; when nothing is drawn, the words describe
instead of pointing. Works for every supported diagram kind, with no model call.
"""

from __future__ import annotations

import re
from fractions import Fraction

_VISUAL = (r"rectangles?|squares?|circles?|triangles?|curves?|tangents?|bars?|lines?|graphs?|staircases?|stairs|"
           r"trees?|branch(?:es)?|arrows?|dots?|groups?|pies?|grids?|shading|shaded (?:parts?|areas?|regions?)|"
           r"dashed lines?|number lines?|hills?|slopes?|pieces?|parts?|axes|axis")
_PLACE = r"(?:on the page|in the (?:picture|diagram|drawing|figure|graph)|shown|drawn|below|above)"
_NUM = re.compile(r"(?<![\d.])-?\d+(?:\.\d+)?(?:/\d+)?")
_DENOM = {2: "halves", 3: "thirds", 4: "quarters", 5: "fifths", 6: "sixths", 8: "eighths", 9: "ninths", 10: "tenths", 12: "twelfths"}

# what each kind draws (singular stems are matched with an optional plural)
_NOUNS = {
    "slope": {"line", "staircase", "stairs", "step", "hill", "slope", "dashed line", "triangle"},
    "fraction": {"bar", "part", "piece", "shading", "shaded part"},
    "fraction_add": {"bar", "part", "piece", "shading", "shaded part"},
    "groups": {"group", "dot"},
    "area": {"curve", "graph", "line", "area", "shading", "shaded area", "shaded region", "axis", "axes"},
    "tree": {"tree", "branch", "arrow"},
}


def _f(v) -> Fraction | None:
    try:
        return Fraction(str(v).strip())
    except (ValueError, ZeroDivisionError):
        return None


def _fmt(f: Fraction) -> str:
    return str(f.numerator) if f.denominator == 1 else f"{f.numerator}/{f.denominator}"


def _name(d: int) -> str:
    return _DENOM.get(d, f"{d}ths")


def _texts(action: dict) -> list[str]:
    out = [str(action.get(k) or "") for k in ("title", "caption", "expression")]
    out += [str(l.get("text") or "") for l in action.get("sideLabels") or [] if isinstance(l, dict)]
    return out


def scene(kind: str, example: dict | None, action: dict | None, reveal: bool) -> dict:
    """What is on the page this turn. kind "" with no action = nothing drawn; a free (unbuilt) diagram = unchecked."""
    if not action:
        return {"drawn": False, "nouns": set(), "numbers": set(), "parts": set(), "caption": None, "facts": []}
    if kind not in _NOUNS:
        return {"drawn": True, "nouns": None, "numbers": None, "parts": set(), "caption": None, "facts": []}
    ex = example or {}
    nums = {"1"}
    for t in _texts(action):
        for n in _NUM.findall(t):
            nums.add(n.lstrip("-"))
            if "/" in n:
                nums.update(n.lstrip("-").split("/"))
    sc = {"drawn": True, "nouns": _NOUNS[kind], "numbers": nums, "parts": set(), "caption": None, "facts": []}
    if kind == "slope":
        rise, run = _f(ex.get("rise")), _f(ex.get("run"))
        if rise is not None and run:
            up = "up" if rise > 0 else "down"
            sc["caption"] = f"On the page, the line goes {_fmt(abs(run))} across and {_fmt(abs(rise))} {up}." + (f" Its slope is {_fmt(rise)} ÷ {_fmt(abs(run))} = {_fmt(rise / run)}." if reveal else "")
            sc["facts"] = [rf"\b{_fmt(abs(run))}\b", rf"\b{_fmt(abs(rise))}\b"]
    elif kind == "fraction":
        n, k = _f(ex.get("parts")), _f(ex.get("shaded"))
        if n and k is not None:
            sc["parts"] = {int(n)}
            sc["caption"] = f"On the page, the bar is cut into {int(n)} equal parts and {int(k)} of them are shaded."
            sc["facts"] = [rf"\b{int(n)}\b|{_name(int(n))}"]
    elif kind == "fraction_add":
        a, b = _f(ex.get("a")), _f(ex.get("b"))
        if a and b:
            from math import lcm
            d = lcm(a.denominator, b.denominator)
            ka, kb = int(a * d), int(b * d)
            sc["parts"] = {d}
            old = [_name(x) for x in dict.fromkeys((a.denominator, b.denominator)) if x != d]
            changed = f"the {' and '.join(old)} have been changed into {_name(d)}" if old else f"both are in {_name(d)}"
            sc["caption"] = (f"On the page, {changed}: each bar is cut into {d} equal parts, so {_fmt(a)} = {ka}/{d} and {_fmt(b)} = {kb}/{d}."
                             + (f" Together that is {ka + kb}/{d}." if reveal else ""))
            # the words must say that both bars are in the common parts (not halves and thirds)
            sc["facts"] = [rf"{_name(d)}|\b{d}\s+(?:equal\s+)?(?:parts|pieces)|/{d}\b"]
    elif kind == "groups":
        g, e = _f(ex.get("groups")), _f(ex.get("each"))
        if g and e:
            sc["caption"] = f"On the page there are {int(g)} groups of {int(e)} dots."
            sc["facts"] = [rf"\b{int(g)}\b", rf"\b{int(e)}\b"]
    elif kind == "area":
        lo, hi = _f(ex.get("from")), _f(ex.get("to"))
        if lo is not None and hi is not None:
            sc["caption"] = f"On the page, the graph of y = {ex.get('expression')} has the area from x = {_fmt(lo)} to x = {_fmt(hi)} shaded."
            sc["facts"] = [rf"\b{_fmt(lo)}\b", rf"\b{_fmt(hi)}\b"]
    return sc


def _allowed(noun: str, sc: dict) -> bool:
    if sc["nouns"] is None:
        return True
    n = noun.lower()
    return any(n == a or n == a + "s" or n == a + "es" or (a.endswith("y") and n == a[:-1] + "ies") for a in sc["nouns"])


_REF = re.compile(rf"\b(?P<lead>look at|see|watch)\s+(?:the|this|these)\s+(?P<a>{_VISUAL})\b"
                  rf"|\b(?P<det>this|these)\s+(?P<b>{_VISUAL})\b"
                  rf"|\bthe\s+(?P<c>{_VISUAL})\s+(?={_PLACE})", re.I)


def _points(sentence: str) -> list[str]:
    """The visual nouns a sentence points at on the page."""
    return [m.group("a") or m.group("b") or m.group("c") for m in _REF.finditer(sentence)]


def _describe(sentence: str) -> str:
    """Pointing → describing (used when nothing is drawn)."""
    def sub(m):
        noun = m.group("a") or m.group("b") or m.group("c")
        plural = noun.lower().endswith("s") and not noun.lower().endswith("ss")
        art = "" if plural else ("an " if noun[0].lower() in "aeiou" else "a ")
        if m.group("lead"):
            return ("Picture " if m.group(0)[0].isupper() else "picture ") + art + noun
        return (art.capitalize() if m.group(0)[0].isupper() and art else art) + noun + ("" if m.group("b") else " ")
    s = _REF.sub(sub, sentence)
    s = re.sub(rf",?\s*\b{_PLACE}\b", "", s, flags=re.I)
    return re.sub(r"\s{2,}", " ", s).strip()


def _conflicts(sentence: str, sc: dict) -> bool:
    """A sentence about the drawing whose numbers or partitions are not what is drawn."""
    if sc["numbers"] is None:
        return False
    for m in re.finditer(r"\binto\s+(\d+)\b", sentence, re.I):
        if sc["parts"] and int(m.group(1)) not in sc["parts"]:
            return True
    nums = {n.lstrip("-") for n in _NUM.findall(sentence.replace("−", "-"))}
    return bool(nums - sc["numbers"])


def align(say: str, sc: dict, keep_questions: bool = True) -> tuple[str, bool]:
    """Make the words true to the page. Returns (text, caption_added)."""
    parts = [p for p in re.split(r"(?<=[.!?])\s+", say.strip()) if p]
    out, need = [], False
    for p in parts:
        refs = _points(p)
        placed = re.search(rf"\b{_PLACE}\b|\blook at\b", p, re.I)
        if not sc["drawn"]:
            out.append(_describe(p) if refs or placed else p)
            continue
        if refs and not all(_allowed(r, sc) for r in refs):
            if p.rstrip().endswith("?") and keep_questions:
                out.append(_describe(p))
            else:
                need = True  # points at something that is not on the page
            continue
        if (refs or placed) and _conflicts(p, sc) and not p.rstrip().endswith("?"):
            need = True  # numbers / partitions that are not the drawn ones
            continue
        out.append(p)
    text = " ".join(out)
    missing = sc.get("facts") and not all(re.search(f, text, re.I) for f in sc["facts"])
    added = False
    if sc.get("caption") and (need or missing):
        qs = []
        while out and out[-1].rstrip().endswith("?"):
            qs.insert(0, out.pop())
        out.append(sc["caption"])
        text = " ".join(out + qs)
        added = True
    return text.strip(), added


def question_matches(question: str, sc: dict) -> bool:
    """A check question about the drawing may only use numbers that are on the drawing."""
    if not sc["drawn"] or sc["numbers"] is None:
        return True
    nums = {n.lstrip("-") for n in _NUM.findall(question.replace("−", "-"))}
    return not (nums - sc["numbers"])
