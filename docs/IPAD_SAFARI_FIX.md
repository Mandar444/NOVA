# iPad finger input and handwriting safeguards

Date: 2026-11-29. Baseline: NOVA `voice-dictation` at `1d0ff46`.

## Status

Implemented and verified locally in an isolated checkout. Nothing was pushed or deployed. The original Claude checkout was not edited. The live site will not gain these fixes until they are integrated and deployed.

## Input changes

- Suppress Safari text selection, touch callouts and image dragging on the notebook writing surface, including displayed maths. Keep native input editing and controls usable.
- Keep accepted drawing gestures captured by the stable workspace instead of a transient readback element. Pending button taps retain their original capture until they become drawing gestures.
- Handle cancelled and lost captures without leaving a stuck gesture. Use the final pointer-up position for sparse finger strokes.
- Preserve two-finger pan/zoom, finger drawing in normal Pen mode, and finger panning in explicit stylus-only mode.
- Replace the old global, long-lived click suppression with short, scoped suppression after drawing over a notebook button.

## Recognition changes

- Stop silently changing a predicted variable `x` to multiplication just because it sits between numbers. Ask when the cross is ambiguous.
- Do not let a confident cloud response silently settle an unanswered local `1` versus `/` or `x` versus multiplication question.
- Choosing “something else” for an unknown symbol keeps the cloud reading active. It no longer promotes a placeholder to a confirmed expression or cancels the fallback.
- Reject late local corrections after the user edits ink, changes pages, or makes a newer interpretation choice.
- Explicit Read/Help can read a selected small mark; automatic speck filtering remains.
- Clarify the cloud recognition prompt for finger-written `1`, `/`, `x`, multiplication and integral signs while preserving literal transcription and integral bounds.

The local model weights, confidence thresholds and vocabulary are unchanged. The integral sign is not a trained local class and still needs BharatCode. These changes correct input and interpretation behaviour; they are not evidence of improved classifier accuracy. Ambiguous crosses may now require more confirmation. Provider latency is unchanged.

## Evidence

- Full web regression run: 21 files, 143 tests passed using one worker.
- After the final pending mouse-capture adjustment: all 10 Workspace touch tests passed (one additional test).
- Reader guard tests: 5 passed, exercising the real grouping/parser with controlled classifier scores.
- TypeScript project check passed after the final touch adjustment.
- Production build passed. Vite still reports the existing large bundle warning.
- `git diff --check` passed.

The touch tests use synthetic pointer/touch events in jsdom. Recognition handoff tests exercise the real hook with mocked local/cloud results. They cover behaviour, not actual recognition accuracy. No real iPad, Apple Pencil, finger-written sample set, or live BharatCode vision call was tested for this patch. The server test suite was not rerun; its only change is recognition prompt text.

## Integrating the patch

The accompanying `NOVA_iPad_input_recognition.patch` includes source changes, tests and this note. From the intended NOVA checkout, first inspect its status and verify compatibility:

```powershell
git status --short
git apply --check "C:\Users\smand\Documents\Codex\2026-10-21\we\output\NOVA_iPad_input_recognition.patch"
git apply "C:\Users\smand\Documents\Codex\2026-10-21\we\output\NOVA_iPad_input_recognition.patch"
```

Do not overwrite concurrent work or reset the checkout if application fails. Resolve the small patch against the current source instead. Integrating this patch does not deploy it. Inspect the other undeployed changes on the chosen branch before releasing that branch.

Web checks, from `web` (one worker to reduce memory pressure):

```powershell
node node_modules/vitest/vitest.mjs run --maxWorkers=1
node --test tests/reader-guards.test.mjs
npm run build
```

## Real iPad Safari checks still needed

1. With Pen selected and stylus-only disabled, write with a finger, including a stationary hold followed by a stroke, over blank grid and displayed maths. No native word selection/callout should appear; completed strokes should persist after reload.
2. Tap a notebook action, then drag starting on that action. The tap should work, while the drag should write without accidentally activating the action. Text fields and chat copying should remain usable.
3. Pan/zoom with two fingers, then return to drawing. No stuck gesture or lost completed ink.
4. Write several natural examples containing `1`, `/`, `x`, multiplication and an integral with both bounds. Save an export of the actual strokes and record the literal readback and local/cloud path. Do not judge accuracy using a font or reconstructed image.
5. For a local unknown, choose “something else”. Cloud reading should continue; a square/unknown placeholder must not be accepted as the question. A cloud timeout should retain ink and offer retry/edit.
6. Edit a line while recognition or a symbol correction is pending. The older result must not replace the edited line.

## Platform references

- [MDN: touch-action](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/touch-action)
- [Apple Safari CSS reference: touch callout and selection properties](https://developer.apple.com/library/archive/documentation/AppleApplications/Reference/SafariCSSRef/Articles/StandardCSSProperties.html)

Browser policy support is a reason for the scoped handling above, not a substitute for testing on physical Safari.
