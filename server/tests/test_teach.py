"""Live lesson turns: one bounded model call; the diagram is built from the same example as the words (checked);
questions only when the student can answer; lesson state carried between turns."""
import json
import uuid

from fastapi.testclient import TestClient

from app import services
from app.main import app
from app.maths.lesson_figures import build
from tests.test_teaching import Fake

client = TestClient(app)


def teach(monkeypatch, question, reply, history=(), state=None, topic="differentiation"):
    fake = Fake(json.dumps(reply))
    monkeypatch.setattr(services, "provider", fake)
    b = {"context": {"requestId": str(uuid.uuid4()), "pageId": "p", "contentRevision": 1, "regionId": "page", "sourceHash": "h", "selectionRevision": 0, "interpretationRevision": 0},
         "intent": "teach", "question": question, "lesson": {"id": "ls1", "topic": topic, "state": state}, "problem": None, "current": None,
         "history": [{"role": r, "text": t} for r, t in history], "plotExpression": None, "exam": None, "regionIds": [], "pageLines": []}
    return client.post("/api/v1/tutor", json=b).json(), fake


def test_slope_diagram_is_built_from_the_spoken_example(monkeypatch):
    j, fake = teach(monkeypatch, "Teach me differentiation. I don't know what slope means.", {
        "stage": "explain", "say": "Slope tells how steep a line is. This line goes 6 up for every 2 across, so its slope is 6 ÷ 2 = 3.",
        "question": "", "example": {"kind": "slope", "rise": 6, "run": 2},
        "state": {"concept": "slope", "example": "6 up, 2 across"},
        # a contradictory free diagram from the model is ignored when the example is supported
        "actions": [{"type": "draw_figure", "points": {"A": [0, 0], "B": [2, 0]}, "segments": [["A", "B"]], "sideLabels": [{"between": ["A", "B"], "text": "6 up"}]}]})
    assert len(fake.prompts) == 1
    fig = [a for a in j["actions"] if a["type"] == "draw_figure"]
    assert len(fig) == 1 and fig[0]["hideNames"] is True
    labels = {tuple(l["between"]): l["text"] for l in fig[0]["sideLabels"]}
    assert labels[("O", "R")] == "2 across" and labels[("R", "T")] == "6 up" and labels[("O", "T")] == "slope = 6/2 = 3"
    assert fig[0]["segments"] == [["O", "T"]]  # the sloped line is the one measured; the step is dashed
    assert j["explanation"] == "Slope tells how steep a line is. This line goes 6 up for every 2 across, so its slope is 6 ÷ 2 = 3."  # no forced quiz
    assert j["lesson"]["diagram"] == "ok" and j["lesson"]["state"]["concept"] == "slope"


def test_a_diagram_that_does_not_match_the_words_is_not_drawn(monkeypatch):
    j, _ = teach(monkeypatch, "ok", {"say": "A steep line rises quickly.", "question": "", "example": {"kind": "slope", "rise": 6, "run": 2}, "actions": []})
    assert not j["actions"] and j["lesson"]["diagram"] == "rejected"
    assert build({"kind": "tree", "branches": [["H", "1/2"], ["T", "1/3"]]}, "1/2 1/3")[0] is None  # must sum to 1
    assert build({"kind": "slope", "rise": 6, "run": 0}, "6 0")[0] is None


def test_fraction_bar_and_shaded_area(monkeypatch):
    j, _ = teach(monkeypatch, "Teach me fractions", {"say": "Cut a chapati into 4 equal parts and eat 1. You ate 1/4 of it.", "question": "How much is left?",
                                                     "example": {"kind": "fraction", "parts": 4, "shaded": 1}, "actions": []}, topic="fractions")
    f = j["actions"][0]
    assert f["type"] == "draw_figure" and f["title"] == "1 of 4 equal parts = 1/4" and len(f["dashed"]) == 1 and f["hideNames"]
    j, _ = teach(monkeypatch, "Teach me integration", {"say": "The area under y = x² from 0 to 2 is what we add up.", "question": "",
                                                       "example": {"kind": "area", "expression": "y = x^2", "from": 0, "to": 2}, "actions": []}, topic="integration")
    assert j["actions"][0]["plot"]["shade"] == {"from": 0.0, "to": 2.0}


def test_state_and_history_reach_the_model_and_come_back(monkeypatch):
    j, fake = teach(monkeypatch, "3", {"say": "Yes — 6 up for 2 across is 6 ÷ 2 = 3. That is the slope.", "question": "What is the slope for 8 up, 4 across?",
                                       "example": {"kind": "slope", "rise": 6, "run": 2}, "state": {"concept": "slope"}},
                    history=[("tutor", "What is the slope for 6 up, 2 across?")], state={"concept": "slope", "pending_question": "What is the slope for 6 up, 2 across?"})
    p = fake.prompts[0]
    assert "LESSON STATE: concept: slope; pending_question: What is the slope for 6 up, 2 across?" in p and "STUDENT: 3" in p
    assert j["lesson"]["state"]["pending_question"] == "What is the slope for 8 up, 4 across?"


def test_unknown_kinds_may_use_one_validated_free_diagram(monkeypatch):
    j, _ = teach(monkeypatch, "Teach me angles", {"say": "An angle measures a turn.", "question": "", "example": {"kind": "other"}, "actions": [
        {"type": "draw_figure", "title": "angle", "points": {"A": [0, 0], "B": [4, 0], "C": [3, 3]}, "segments": [["A", "B"], ["A", "C"]], "angleLabels": [{"at": "A", "text": "45°"}]},
        {"type": "run_script", "code": "x"}]}, topic="angles")
    assert [a["type"] for a in j["actions"]] == ["draw_figure"]
