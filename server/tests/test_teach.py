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


def teach(monkeypatch, question, reply, history=(), state=None, topic="differentiation", acknowledged=False):
    fake = Fake(json.dumps(reply))
    monkeypatch.setattr(services, "provider", fake)
    b = {"context": {"requestId": str(uuid.uuid4()), "pageId": "p", "contentRevision": 1, "regionId": "page", "sourceHash": "h", "selectionRevision": 0, "interpretationRevision": 0},
         "intent": "teach", "question": question, "lesson": {"id": "ls1", "topic": topic, "state": state, "acknowledged": acknowledged}, "problem": None, "current": None,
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
    assert labels[("O", "R")] == "2 across" and labels[("R", "T")] == "6 up" and ("O", "T") not in labels
    assert fig[0]["title"] == "slope = rise ÷ run = 6/2 = 3"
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
    # a question is being asked about this bar: the picture shows the parts, not the answer
    assert f["type"] == "draw_figure" and f["title"] == "a whole in 4 equal parts" and len(f["dashed"]) == 1 and f["hideNames"]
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


def test_answer_is_checked_before_the_turn_and_old_questions_are_cleared(monkeypatch):
    st = {"concept": "rise and run", "pending_question": "What is 4 ÷ 2?", "expected_answer": "2"}
    j, fake = teach(monkeypatch, "2", {"say": "Yes, 2 is right: 4 up for 2 across is 4 ÷ 2 = 2.", "question": "", "example": None}, state=st)
    assert "ANSWER CHECK: CORRECT" in fake.prompts[0]
    assert "pending_question" not in j["lesson"]["state"] and "expected_answer" not in j["lesson"]["state"]  # never re-asked
    _, fake = teach(monkeypatch, "8", {"say": "Not quite.", "question": "", "example": None}, state=st)
    assert "ANSWER CHECK: INCORRECT" in fake.prompts[0] and ": 2." in fake.prompts[0] and "Only their final number is known" in fake.prompts[0]
    _, fake = teach(monkeypatch, "I have no idea", {"say": "Let us go slowly.", "question": "", "example": None}, state=st)
    assert "do not quiz" in fake.prompts[0]


def test_words_never_point_at_a_visual_that_is_not_drawn(monkeypatch):
    j, _ = teach(monkeypatch, "Teach me differentiation", {
        "say": "Look at the curve and its dashed tangent in the diagram. Slope means up 6 for 2 across, so 6 ÷ 2 = 3.",
        "question": "", "example": {"kind": "slope", "rise": 6, "run": 2}})
    assert "tangent" not in j["explanation"] and "6 ÷ 2 = 3" in j["explanation"]


def test_fraction_addition_diagram_matches_the_sum(monkeypatch):
    j, _ = teach(monkeypatch, "explain 1/2 + 1/3", {"say": "1/2 is 3/6 and 1/3 is 2/6, so together they make 5/6.", "question": "",
                                                    "example": {"kind": "fraction_add", "a": "1/2", "b": "1/3"}}, topic="fractions")
    f = j["actions"][0]
    assert f["title"] == "1/2 + 1/3 = 3/6 + 2/6 = 5/6" and len(f["dashed"]) == 3 + 2 + 5


def test_confused_or_simpler_requests_get_teaching_not_a_quiz(monkeypatch):
    for said in ("Please explain it more simply.", "I have no idea", "I still don't get it"):
        j, _ = teach(monkeypatch, said, {"say": "Think of 2 equal pieces. Both pieces make the whole bar, 2/2 = 1. So how much is shaded?",
                                          "question": "How much is shaded?", "example": None})
        assert j["lesson"]["question"] == "" and not j["explanation"].endswith("?") and "pending_question" not in j["lesson"]["state"], said


def test_a_check_shows_the_givens_but_never_the_answer(monkeypatch):
    j, _ = teach(monkeypatch, "ask me one", {"say": "This line goes up 8 for 4 across, so the slope is 2. Now you try.", "question": "What is the slope of this line?",
                                             "example": {"kind": "slope", "rise": 8, "run": 4}, "state": {"asks": "slope", "expected_answer": "5"}})
    labels = [l["text"] for a in j["actions"] for l in a.get("sideLabels", [])]
    assert j["actions"][0]["title"] == "slope = rise ÷ run = your turn" and not any("= 2" in x for x in labels)  # givens only
    assert "slope is 2" not in j["explanation"] and j["explanation"].endswith("?")
    st = j["lesson"]["state"]
    assert st["expected_answer"] == "2" and st["key_verified"] == "yes"  # key from the drawn example, not the model's "5"


def test_answer_reading_is_strict():
    from app.services import student_answer, lesson_answer_check
    from fractions import Fraction
    for r in ("2", "2.0", "4/2", "My answer is 2; rise is 6 and run is 3", "is it 2?"):
        assert student_answer(r) == Fraction(2), r
    assert student_answer("6 and 3") is None
    assert lesson_answer_check("Q?", "2", "6 and 3", True).startswith("UNCLEAR")
    assert "not independently checked" in lesson_answer_check("Q?", "2", "3", False)
    assert "Only their final number is known" in lesson_answer_check("Q?", "2", "3", True)


def test_lessons_refused_during_an_unrevealed_test(monkeypatch):
    fake = Fake("{}")
    monkeypatch.setattr(services, "provider", fake)
    b = {"context": {"requestId": str(uuid.uuid4()), "pageId": "p", "contentRevision": 1, "regionId": "page", "sourceHash": "h", "selectionRevision": 0, "interpretationRevision": 0},
         "intent": "teach", "question": "go on", "lesson": {"id": "ls1", "topic": "slope"}, "problem": None, "current": None, "history": [],
         "plotExpression": None, "exam": {"id": "q1", "number": "1", "text": "Find the slope", "answer": "2", "reveal": False}, "regionIds": [], "pageLines": []}
    r = client.post("/api/v1/tutor", json=b)
    assert r.status_code >= 400 and fake.prompts == []


def test_a_check_drops_the_result_even_in_words(monkeypatch):
    j, _ = teach(monkeypatch, "teach me 1/2 + 1/3", {"say": "Cut both bars into 6 parts. 1/2 becomes 3/6 and 1/3 becomes 2/6, so together we have 5 of the 6 pieces. How many shaded pieces now?",
                                                    "question": "How many shaded pieces are there now, out of 6?", "example": {"kind": "fraction_add", "a": "1/2", "b": "1/3"}, "state": {"asks": "other", "expected_answer": "5/6"}}, topic="fractions")
    assert "5 of the 6" not in j["explanation"] and "Cut both bars into 6 parts." in j["explanation"]
    assert j["actions"][0]["title"] == "1/2 + 1/3 = your turn" and j["lesson"]["state"]["key_verified"] == "no"


def test_givens_stated_only_in_the_question_still_draw(monkeypatch):
    j, _ = teach(monkeypatch, "3", {"say": "Yes, 3 is correct!", "question": "A new staircase rises 8 while going 4 across. What is its slope?",
                                     "example": {"kind": "slope", "rise": 8, "run": 4}, "state": {"asks": "slope"}})
    assert j["lesson"]["diagram"] == "ok" and j["actions"][0]["title"] == "slope = rise ÷ run = your turn"


def test_an_explanation_without_the_result_draws_the_givens_only(monkeypatch):
    j, _ = teach(monkeypatch, "teach me 1/2 + 1/3", {"say": "Both bars must be cut into the same number of parts: 1/2 and 1/3 become sixths.", "question": "",
                                                    "example": {"kind": "fraction_add", "a": "1/2", "b": "1/3"}}, topic="fractions")
    assert j["lesson"]["diagram"] == "ok" and j["actions"][0]["title"] == "1/2 + 1/3 = your turn"


def test_no_drawing_means_no_pointing_at_one(monkeypatch):
    j, _ = teach(monkeypatch, "Teach me integration", {"say": "Look at the rectangle: its base runs from 0 to 2, and its height is 3.", "question": "What is its area?",
                                                         "example": None}, topic="integration")
    assert j["actions"] == [] or all(a["type"] == "speak" for a in j["actions"])
    assert j["explanation"].startswith("Picture a rectangle: its base runs from 0 to 2")


def test_a_negative_answer_is_hidden_and_the_question_is_asked_once(monkeypatch):
    j, _ = teach(monkeypatch, "2", {"say": "Yes, 2 is right! Going down 6 for 3 across gives slope \u22126 \u00f7 3, which is \u22122. A line goes down 8 while you walk 4 across. What is its slope?",
                                     "question": "A line goes down 8 while you walk 4 across. What is its slope?",
                                     "example": {"kind": "slope", "rise": -8, "run": 4}, "state": {"asks": "slope"}})
    assert "\u22122" not in j["explanation"] and j["lesson"]["state"]["expected_answer"] == "-2"
    assert j["explanation"].count("What is its slope?") == 1
