"""Unit tests for POST /api/v1/circuit/read (mocked provider — no live API calls)."""
from __future__ import annotations

import asyncio
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

from app import circuit_vision
from app.errors import ApiError


def _fake_settings():
    return replace(circuit_vision.settings, api_key="test-key")


def test_read_circuit_valid_and_sanitized():
    reply = SimpleNamespace(
        text='```json\n{"title":"Series 2R","components":[{"id":"V1","kind":"battery","label":"V1","from":"n0","to":"n1","value":12},{"id":"R1","kind":"resistor","label":"R1","from":"n1","to":"n2","value":"4Ω"},{"id":"BAD","kind":"laser","from":"n2","to":"n0","value":5},{"id":"R2","kind":"resistor","label":"R2","from":"n2","to":"n0","value":-3}]}\n```',
        latency_ms=42,
        incomplete=False,
    )
    with patch.object(circuit_vision, "settings", _fake_settings()), \
         patch.object(circuit_vision.provider, "generate", new=AsyncMock(return_value=reply)) as gen:
        out = asyncio.run(circuit_vision.read_circuit_image("AAAA", "req-1"))

    assert out["title"] == "Series 2R"
    assert [c["id"] for c in out["components"]] == ["V1", "R1", "R2"]
    assert out["components"][0]["value"] == 12.0
    assert out["components"][1]["value"] == 4.0
    assert out["components"][2]["value"] is None  # negative value stripped, never trusted
    # Confirm real provider signature was used
    kwargs = gen.call_args.kwargs
    assert "instructions" in kwargs and "images" in kwargs
    assert kwargs["images"][0].startswith("data:image/png;base64,")


def test_read_circuit_rejects_non_json():
    reply = SimpleNamespace(text="I see a nice drawing!", latency_ms=10, incomplete=False)
    with patch.object(circuit_vision, "settings", _fake_settings()), \
         patch.object(circuit_vision.provider, "generate", new=AsyncMock(return_value=reply)):
        with pytest.raises(ApiError) as exc:
            asyncio.run(circuit_vision.read_circuit_image("AAAA", "req-2"))
    assert exc.value.code == "INVALID_MODEL_OUTPUT"


def test_read_circuit_rejects_empty_components():
    reply = SimpleNamespace(text='{"title":"Empty","components":[{"kind":"unknown"}]}', latency_ms=10, incomplete=False)
    with patch.object(circuit_vision, "settings", _fake_settings()), \
         patch.object(circuit_vision.provider, "generate", new=AsyncMock(return_value=reply)):
        with pytest.raises(ApiError) as exc:
            asyncio.run(circuit_vision.read_circuit_image("AAAA", "req-3"))
    assert exc.value.code == "INVALID_MODEL_OUTPUT"
