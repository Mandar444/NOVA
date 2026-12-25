"""Hand-drawn electrical circuit reader via BharatCode Vision.

Takes a PNG image of a drawn circuit diagram (NEVER runs math letter/number OCR on it!)
and asks Vision AI to return strictly validated Netlist JSON:
  {
    "title": "...",
    "components": [
      { "id": "V1", "kind": "battery|resistor|bulb|ammeter|voltmeter|switch",
        "label": "V1", "from": "n0", "to": "n1", "value": 12, "closed": true }
    ]
  }
The frontend solves exact node voltages, currents, ammeter/voltmeter readings, and bulb power
deterministically using local MNA Kirchhoff math (mnaSolver.ts) — zero LLM math guessing!
"""
from __future__ import annotations

import json
import re
from typing import Literal

from pydantic import BaseModel, Field

from .config import settings
from .errors import ApiError
from .providers.bharatcode import parse_json_object, provider


class CircuitComponent(BaseModel):
    id: str = Field(max_length=24)
    kind: Literal["battery", "resistor", "bulb", "ammeter", "voltmeter", "switch"]
    label: str = Field(max_length=24)
    from_node: str = Field(alias="from", max_length=16)
    to_node: str = Field(alias="to", max_length=16)
    value: float | None = None
    closed: bool = True

    model_config = {"populate_by_name": True}


class CircuitNetlist(BaseModel):
    title: str = "Hand-drawn circuit"
    components: list[CircuitComponent] = Field(default_factory=list, max_length=16)
    notes: str = ""


_PROMPT = """You are reading a hand-drawn electrical circuit diagram from a student's notebook.
Return ONLY valid JSON (no markdown fences, no commentary) matching this exact schema:
{
  "title": "short description e.g. Series circuit with 2 resistors",
  "components": [
    { "id": "V1", "kind": "battery", "label": "V1", "from": "n0", "to": "n1", "value": 12 },
    { "id": "R1", "kind": "resistor", "label": "R1", "from": "n1", "to": "n2", "value": 4 }
  ],
  "notes": "brief plain-English summary of assumptions if any label/value was unreadable"
}
Rules:
- Allowed "kind" values ONLY: "battery", "resistor", "bulb", "ammeter", "voltmeter", "switch".
- Always use node "n0" for the negative terminal of the main battery.
- If a resistor/bulb/battery value is written (like 12V, 4Ω, 6 ohm), put that positive number in "value".
- If no value is legible on a battery, omit "value" (null) — do NOT invent fake numbers silently; mention it in "notes".
- Never output any text outside the JSON object.
"""


def _extract_json(text: str) -> dict | None:
    s = text.strip()
    s = re.sub(r"^```(?:json)?\s*|\s*```$", "", s, flags=re.IGNORECASE).strip()
    try:
        obj = json.loads(s)
        return obj if isinstance(obj, dict) else None
    except Exception:
        m = re.search(r"\{[\s\S]*\}", s)
        if not m:
            return None
        try:
            obj = json.loads(m.group(0))
            return obj if isinstance(obj, dict) else None
        except Exception:
            return None


async def read_circuit_image(image_png: str, request_id: str) -> dict:
    if not settings.key_configured:
        raise ApiError("AUTH_REQUIRED", "BharatCode Vision key is not configured.", request_id, retryable=False)
    model_name = settings.model
    raw = await provider.generate(
        instructions=_PROMPT,
        text="Read this hand-drawn electrical circuit diagram into Netlist JSON.",
        images=[f"data:image/png;base64,{image_png}"],
        max_tokens=900,
        request_id=request_id,
        temperature=0.0,
        timeout_s=22.0,
    )
    try:
        parsed = parse_json_object(raw.text)
    except ValueError:
        parsed = _extract_json(raw.text)
    if not parsed:
        raise ApiError("INVALID_MODEL_OUTPUT", "Could not read a valid circuit netlist from this drawing. Try labelling V and Ω clearly.", request_id, retryable=True)
    # Sanitize component values strictly (positive finite only)
    comps: list[dict] = []
    for i, c in enumerate((parsed.get("components") or [])[:16]):
        if not isinstance(c, dict):
            continue
        kind = str(c.get("kind", "")).lower().strip()
        if kind not in ("battery", "resistor", "bulb", "ammeter", "voltmeter", "switch"):
            continue
        val = c.get("value")
        clean_val = None
        if isinstance(val, (int, float)) and val > 0 and val <= 100000:
            clean_val = float(val)
        elif isinstance(val, str):
            m = re.search(r"(\d+(?:\.\d+)?)", val)
            if m and float(m.group(1)) > 0:
                clean_val = float(m.group(1))
        comps.append({
            "id": str(c.get("id") or f"C{i+1}")[:24],
            "kind": kind,
            "label": str(c.get("label") or c.get("id") or kind.title())[:24],
            "from": str(c.get("from") or f"n{i}")[:16],
            "to": str(c.get("to") or f"n{i+1}")[:16],
            "value": clean_val,
            "closed": bool(c.get("closed", True)),
        })
    if not comps:
        raise ApiError("INVALID_MODEL_OUTPUT", "No circuit components were detected in this drawing.", request_id, retryable=True)
    return {
        "title": str(parsed.get("title") or "Hand-drawn circuit")[:80],
        "components": comps,
        "notes": str(parsed.get("notes") or "")[:300],
        "model": model_name,
    }
