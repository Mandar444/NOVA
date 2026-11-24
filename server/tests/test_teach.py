"""Live lesson turns: one bounded model call; only validated diagram primitives reach the page; one question per turn."""
import json
import uuid

from fastapi.testclient import TestClient

from app import services
from app.main import app
from tests.test_teaching import Fake

client = TestClient(app)


def teach(question, reply, history=()):
    fake = Fake(json.dumps(reply))
    services.provider = fake
    b = {"context": {"requestId": str(uuid.uuid4()), "pageId": "p", "contentRevision": 1, "regionId": "page", "sourceHash": "h", "selectionRevision": 0, "interpretationRevision": 0},
         "intent": "teach", "question": question, "lesson": {"id": "ls1", "topic": "integration"}, "problem": None, "current": None,
         "history": [{"role": r, "text": t} for r, t in history], "plotExpression": None, "exam": None, "regionIds": [], "pageLines": []}
    return client.post("/api/v1/tutor", json=b).json(), fake


def test_a_turn_has_words_a_validated_diagram_and_one_question(monkeypatch):
    monkeypatch.setattr(services, "provider", services.provider)
    j, fake = teach("Teach me integration", {
        "topic": "integration", "stage": "explain", "say": "Integration adds up area under a curve.", "question": "What area is shaded?",
        "actions": [
            {"type": "plot_function", "expression": "y = x^2", "xMin": -1, "xMax": 3, "shadeFrom": 0, "shadeTo": 2},
            {"type": "draw_figure", "title": "Car", "points": {"A": [0, 0], "B": [4, 0]}, "segments": [], "arrows": [["A", "B"], ["A", "Z"]]},
            {"type": "run_script", "code": "alert(1)"},
            {"type": "html", "html": "<script>x</script>"},
        ]})
    assert len(fake.prompts) == 1  # one bounded model call per turn
    types = [a["type"] for a in j["actions"]]
    assert types == ["plot_function", "draw_figure"]  # no unknown / executable actions
    plot = j["actions"][0]["plot"]
    assert plot["shade"] == {"from": 0.0, "to": 2.0}
    assert j["actions"][1]["arrows"] == [["A", "B"]]  # an arrow to an unknown point is dropped
    assert all(a["anchorRegionId"] == "page" for a in j["actions"])  # never anchored to student ink
    assert j["explanation"].endswith("What area is shaded?") and j["lesson"]["stage"] == "explain"


def test_shading_outside_the_graph_and_wrong_numbers_are_rejected(monkeypatch):
    j, _ = teach("ok", {"say": "Here is the curve.", "question": "Where is it steepest?", "actions": [
        {"type": "plot_function", "expression": "y = x^2", "xMin": 0, "xMax": 2, "shadeFrom": -5, "shadeTo": 9},
        {"type": "write_lines", "title": "Rule", "lines": ["2 + 2 = 5", "d/dx x^2 = 2x"]}]})
    assert "shade" not in j["actions"][0]["plot"] or j["actions"][0]["plot"]["shade"] is None
    lines = [x for a in j["actions"] if a["type"] == "write_lines" for x in a["lines"]]
    assert "2 + 2 = 5" not in lines  # a false statement is never written


def test_history_and_topic_reach_the_model(monkeypatch):
    j, fake = teach("I don't get it", {"say": "Think of filling a jug.", "question": "Does the area grow or shrink?", "actions": []},
                    history=[("student", "Teach me integration"), ("tutor", "Integration adds up area. What is area?")])
    p = fake.prompts[0]
    assert "LESSON TOPIC: integration" in p and "Integration adds up area" in p and "STUDENT: I don't get it" in p
