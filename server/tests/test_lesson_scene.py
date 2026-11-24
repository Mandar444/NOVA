"""The words of a lesson turn agree with what is really drawn; exact instant verdicts on verified answers."""

from app.maths import lesson_figures, lesson_scene
from tests.test_teach import client, teach  # the same fake-provider harness as the lesson tests


def _scene(kind, ex, reveal=True, say="x"):
    act, _ = lesson_figures.build({"kind": kind, **ex}, say, reveal)
    assert act, kind
    return lesson_scene.scene(kind, ex, act, reveal)


def test_nothing_drawn_means_no_visible_rectangle():
    sc = lesson_scene.scene("", None, None, True)
    for said in ("Before curves, let's check the area of this rectangle, which is 3 wide and 2 tall.",
                 "Look at the rectangle: its base runs from 0 to 2.",
                 "The rectangle shown on the page is 3 wide."):
        out, _ = lesson_scene.align(said, sc)
        assert "this rectangle" not in out.lower() and "look at" not in out.lower() and "on the page" not in out.lower(), out
        assert "rectangle" in out  # still described, never pointed at


def test_bars_cut_into_sixths_are_explained_as_sixths():
    sc = _scene("fraction_add", {"a": "1/2", "b": "1/3"}, say="1/2 + 1/3 = 5/6")
    out, added = lesson_scene.align("You can't add 1/2 and 1/3 directly. Look at the bars: one is cut into 2 parts, the other into 3. "
                                    "To add, we need the same size pieces.", sc)
    assert "cut into 2 parts" not in out and added
    assert "halves and thirds have been changed into sixths" in out and "3/6" in out and "2/6" in out


def test_words_that_already_match_the_bars_are_left_alone():
    sc = _scene("fraction_add", {"a": "1/2", "b": "1/3"}, say="5/6")
    said = "Cut both bars into 6 equal parts. Then 1/2 becomes 3/6 and 1/3 becomes 2/6, so together they make 5/6."
    assert lesson_scene.align(said, sc) == (said, False)


def test_pointing_at_numbers_that_are_not_drawn_is_corrected_for_every_kind():
    cases = [("slope", {"rise": 8, "run": 4}, "Look at this line: it climbs 6 while moving 2 across.", "4 across and 8 up"),
             ("groups", {"groups": 3, "each": 4}, "Look at these groups: 2 groups of 5 dots.", "3 groups of 4 dots"),
             ("fraction", {"parts": 4, "shaded": 1}, "Look at the bar: it is cut into 3 parts.", "cut into 4 equal parts")]
    for kind, ex, said, fact in cases:
        sc = _scene(kind, ex, say="8 4 6 2 3 1 5 12")
        out, added = lesson_scene.align(said, sc)
        assert added and fact in out and said not in out, (kind, out)


def test_a_drawn_diagram_never_hears_about_a_tangent_it_does_not_show():
    sc = _scene("slope", {"rise": 6, "run": 2}, say="6 2 3")
    out, _ = lesson_scene.align("Look at the curve and its dashed tangent. Slope means up 6 for 2 across, so 6 ÷ 2 = 3.", sc)
    assert "tangent" not in out and "6 ÷ 2 = 3" in out


def test_a_check_about_other_numbers_gets_no_mismatched_picture_and_no_verified_key(monkeypatch):
    j, _ = teach(monkeypatch, "3", {"say": "Good.", "question": "If a line rises 8 while moving 4 across, what is its steepness?",
                                     "example": {"kind": "slope", "rise": 6, "run": 2}, "state": {"asks": "slope", "expected_answer": "2"}})
    assert j["actions"] == [] and j["lesson"]["state"].get("key_verified") == "no"


def test_instant_verdict_only_for_verified_keys_and_clear_answers():
    st = {"pending_question": "What is the slope?", "expected_answer": "-2", "key_verified": "yes"}
    post = lambda body: client.post("/api/v1/lesson/check", json=body).json()
    assert post({"state": st, "reply": "-2"}) == {"verdict": "correct", "text": "Yes — -2 is right."}
    assert post({"state": st, "reply": "my answer is 2"})["verdict"] == "incorrect"
    assert post({"state": st, "reply": "6 and 3"})["verdict"] is None  # unclear: no verdict
    assert post({"state": {**st, "key_verified": "no"}, "reply": "-2"})["verdict"] is None  # unchecked key: no verdict
    assert post({"state": st, "reply": "I don't get it"})["verdict"] is None
    exam = {"id": "q1", "number": "1", "text": "t", "answer": "a", "reveal": False}
    assert post({"state": st, "reply": "-2", "exam": exam})["verdict"] is None  # test rules


def test_an_acknowledged_answer_is_not_judged_twice(monkeypatch):
    st = {"pending_question": "What is the slope?", "expected_answer": "-2", "key_verified": "yes"}
    j, fake = teach(monkeypatch, "-2", {"say": "Yes, -2 is correct! A line going down has a negative slope. Next, think about a flat line.",
                                        "question": "", "example": None}, state=st, acknowledged=True)
    assert "ALREADY SHOWN TO THE STUDENT" in fake.prompts[0]
    assert not j["explanation"].lower().startswith("yes") and j["explanation"].startswith("A line going down")


def test_the_question_never_gets_the_caption(monkeypatch):
    j, _ = teach(monkeypatch, "ask me", {"say": "A line drops 2 while going 2 across. Downhill means the rise is negative.", "question": "What is its slope?",
                                         "example": {"kind": "slope", "rise": -2, "run": 2}, "state": {"asks": "slope"}})
    assert j["lesson"]["question"] == "What is its slope?" and j["lesson"]["state"]["key_verified"] == "yes"


def test_a_named_calculation_sets_the_key_not_the_drawing(monkeypatch):
    j, _ = teach(monkeypatch, "ask me", {"say": "This downhill line falls 6 while going 2 across.", "question": "What is 6 ÷ 2?",
                                         "example": {"kind": "slope", "rise": -6, "run": 2}, "state": {"asks": "slope", "expected_answer": "-3"}})
    st = j["lesson"]["state"]
    assert st["expected_answer"] == "3" and st["key_verified"] == "yes"


def test_a_drawn_key_that_disagrees_with_the_model_stays_unverified(monkeypatch):
    j, _ = teach(monkeypatch, "ask me", {"say": "This line falls 6 while going 2 across.", "question": "How far does it fall for each step across?",
                                         "example": {"kind": "slope", "rise": -6, "run": 2}, "state": {"asks": "slope", "expected_answer": "3"}})
    assert j["lesson"]["state"]["key_verified"] == "no"


def test_the_bars_total_is_a_verified_key(monkeypatch):
    j, _ = teach(monkeypatch, "ask me", {"say": "Both bars are cut into 6 equal parts: 1/2 is 3/6 and 1/3 is 2/6.", "question": "How many shaded parts are there out of 6, as a fraction?",
                                         "example": {"kind": "fraction_add", "a": "1/2", "b": "1/3"}, "state": {"asks": "fraction", "expected_answer": "5/6"}}, topic="fractions")
    st = j["lesson"]["state"]
    assert st["expected_answer"] == "5/6" and st["key_verified"] == "yes"


def test_quarters_caption_names_only_what_changed():
    sc = _scene("fraction_add", {"a": "1/2", "b": "1/4"}, say="3/4")
    assert sc["caption"].startswith("On the page, the halves have been changed into quarters:")


def test_the_shown_question_is_the_checked_question(monkeypatch):
    j, _ = teach(monkeypatch, "ask me", {"say": "Both bars are cut into 6 equal pieces: 3/6 and 2/6. Count the shaded pieces. How many sixths in total?",
                                         "question": "What do the bars add up to?", "example": {"kind": "fraction_add", "a": "1/2", "b": "1/3"},
                                         "state": {"asks": "sum", "expected_answer": "5/6"}}, topic="fractions")
    assert j["explanation"].endswith("Count the shaded pieces. What do the bars add up to?") and "How many sixths" not in j["explanation"]
    assert j["explanation"].count("?") == 1
