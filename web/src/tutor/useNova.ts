// Recognition + tutor controller. Every response is applied only if its echoed context still matches:
// same page, same content (region hash for readings; global contentRevision for tutor actions),
// no active pen stroke, and the latest request generation.

import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type RefObject } from 'react'
import { isEquationInX, isTinyRegion, readingText, type DocAction, type DocState, isLargeStroke } from '../notebook/doc'
import { uuid } from '../notebook/ids'
import type { Page, Reading, Rect, Region, TutorAction, TutorObject, Turn } from '../notebook/types'
import { renderRegion } from '../recognition/render'
import { inflate, intersects, strokeBounds, union } from '../notebook/geometry'
import { BudgetError, RecognitionScheduler, type HelpBudget, type ReadPhase } from '../recognition/scheduler'
import { speak, stopSpeaking, voiceRepliesOn } from '../voice/speech'
import { trace } from './trace'
import { readLocally, localReaderEnabled, warmLocalReader, engineText, type LocalResult, type LocalAnswers } from '../recognition/localReader'
import { canOfferLocalReading, cloudReadingReview } from '../recognition/readingSafety'
import { ApiFailure, INTERACTIVE_DEADLINE_MS, TEACHING_DEADLINE_MS, api, type Clarification, type RequestContext, type TutorPayload, type TutorResult } from './api'
import { estimateSize, placeBatch } from './layout'
import { getLibrary } from '../handwriting/library'
import { placeInk } from '../handwriting/place'
import { chosenOption } from './options'
import { composeExplained } from '../handwriting/explain'
import { blockBounds, composeLines, composeTable, moveBlock, placeBlock, placeInView, blockObstacles, type Block } from '../handwriting/blocks'
import { composeFigure, figureText } from '../handwriting/figure'
import { styleFromRegion } from '../handwriting/style'
import { buildSimplerExplain, buildStepItems, type StepSessionState } from './stepLoop'

export type Intent = TutorPayload['intent']

export interface TutorStatus {
  state: 'idle' | 'working' | 'error' | 'notice'
  message?: string
  anchorRegionId?: string
  retry?: () => void
  retryable?: boolean
  edit?: string // region whose text the student can type instead (recovery when reading fails)
  alt?: { label: string; run: () => void } // a different, permitted kind of help (e.g. explain the printed question)
  question?: string // which question this is about ("Question 3"), shown with the recovery
}

/** A clarification NOVA is waiting for, with the action to run again once the student has chosen. Keyed by the line it
 *  is about and the content it was asked for: a late reply never replaces another question's card. */
export interface PendingClarify extends Clarification { intent: Intent; question0: string; sourceHash: string; exam?: AskExtra['exam']; anchorRect?: Rect; workRegionId?: string }
export interface AskExtra { exam?: NonNullable<TutorPayload['exam']>; anchorRect?: Rect; speak?: boolean; workRegionId?: string; historyKey?: string; budget?: HelpBudget; lesson?: { id: string; topic: string }; acked?: boolean }

interface Options {
  stateRef: RefObject<DocState>
  dispatch: Dispatch<DocAction>
  pageId: string
  assist: boolean
  autoAnswer: boolean
  speechEnabled: boolean
  background: RefObject<HTMLImageElement | null>
  penActive: RefObject<boolean>
  onCapReached: () => void
  onBatchApplied: (count: number, batchId: string) => void
  /** The part of the notebook the student can see right now (notebook coordinates, chrome / Ask / keyboard excluded). */
  visibleArea?: () => Rect | null
  /** Nothing fits in view: ask the student where these items go (they never cover the student's work). */
  onNeedsPlacement?: (hold: { count: number; place: (at: { x: number; y: number }) => void; cancel: () => void }) => void
}

function makeContext(page: Page, region: Region, reading?: Reading): RequestContext {
  return {
    requestId: uuid(),
    pageId: page.id,
    contentRevision: page.contentRevision,
    regionId: region.id,
    sourceHash: region.sourceHash,
    selectionRevision: page.selectionRevision,
    interpretationRevision: reading?.interpretationRevision ?? 0,
  }
}

async function waitFor(cond: () => boolean, ms = 1500) {
  const start = Date.now()
  while (!cond() && Date.now() - start < ms) await new Promise((r) => setTimeout(r, 16))
}

function sameContext(a: RequestContext, b: RequestContext) {
  return (Object.keys(a) as (keyof RequestContext)[]).every((k) => a[k] === b[k])
}

/**
 * A drawing near this line (triangle, circle, angles, labelled sides): render it with its labels and the line itself,
 * so the model can read the diagram. Plain lines of writing are not diagrams.
 */
async function diagramNear(page: Page, line: Region): Promise<string | undefined> {
  const near = (r: Rect) => {
    const dx = Math.max(0, r.x - (line.bounds.x + line.bounds.w), line.bounds.x - (r.x + r.w))
    const dy = Math.max(0, r.y - (line.bounds.y + line.bounds.h), line.bounds.y - (r.y + r.h))
    return Math.hypot(dx, dy) < 700
  }
  const isDrawing = (r: Region) => r.id !== line.id && (isLargeStroke(r.bounds) || r.bounds.h > 170 || page.readings[r.id]?.status === 'none')
  const drawings = page.regions.filter((r) => isDrawing(r) && near(r.bounds))
  if (!drawings.length) return undefined
  let area = union([line.bounds, ...drawings.map((r) => r.bounds)])
  // the labels written on and around the drawing belong to it ("5 cm", "x", "40°", "A")
  area = union([area, ...page.regions.filter((r) => intersects(inflate(area, 40), r.bounds)).map((r) => r.bounds)])
  const ids = page.strokes.filter((s) => intersects(inflate(area, 4), strokeBounds(s))).map((s) => s.id)
  const img = await renderRegion(page, ids, area)
  return img.png
}

/** "x = ?", "x =", "f'(2) = ?", "find x", "derive …": a question about the problem above. */
const isQuestion = (t: string) => /\?|^\s*[a-zθ]\s*=\s*$|^\s*(find|solve|derive|prove|show|hence|evaluate|differentiate|integrate|simplify)\b/i.test(t)

/** Is this line a working step under the problem (just below it, things moved across "="), or a new question? */
function isWorkingStep(page: Page, problemId: string, line: { bounds: Rect }, text: string): boolean {
  const pr = page.regions.find((r) => r.id === problemId)
  const ptext = readingText(page.readings[problemId])
  if (!pr || !ptext) return false
  const h = Math.max(40, pr.bounds.h)
  const below = line.bounds.y > pr.bounds.y + h * 0.5 && line.bounds.y - (pr.bounds.y + pr.bounds.h) < h * 14
  const alongside = line.bounds.x < pr.bounds.x + pr.bounds.w + 200 && line.bounds.x + line.bounds.w > pr.bounds.x - 200
  if (!below || !alongside) return false
  // "ax + b = c" written again under "ax + b = c" is a new question, not a step
  const start = /^\s*-?\d*\.?\d*\s*[a-zθ]\s*[+-]\s*\d+\.?\d*\s*=\s*-?\d+\.?\d*\s*$/i
  if (start.test(ptext) && start.test(text)) return false
  return true
}

/** What a lesson is on now (concept, example, pending question): kept between turns and across reloads. */
function loadLessonState(id: string): Record<string, string> | null {
  try { return JSON.parse(localStorage.getItem(`nova.lessonState.${id}`) || 'null') } catch { return null }
}
function saveLessonState(id: string, s: Record<string, string>) {
  try { localStorage.setItem(`nova.lessonState.${id}`, JSON.stringify(s)) } catch { /* private mode */ }
}

/** A follow-up to the previous teaching turn rather than a new question. */
export const FOLLOW_UP = /\b(still (don['’]?t|do not|can['’]?t) (get|understand|see)|(don['’]?t|do not) (get|understand)|explain (it |that |this )?(again|differently|another way|more simply)|another way|differently|simpler|what do you mean|i['’]?m (lost|confused)|confused|why\??$|^why\b|one more time|go slower)/i

export function useNova(o: Options) {
  const [phases, setPhases] = useState<Record<string, { phase: ReadPhase; error?: string; since?: number }>>({})
  // local reader results that were NOT reliable enough to act on alone: their symbol questions are shown while the cloud reads
  const [localPending, setLocalPending] = useState<Record<string, { sourceHash: string; read: LocalResult; answers: LocalAnswers }>>({})
  const localRef = useRef(localPending)
  localRef.current = localPending
  const localAnswerSeq = useRef(new Map<string, number>())
  const localCacheRef = useRef(new Map<string, { sourceHash: string; read: Awaited<ReturnType<typeof readLocally>> }>())
  useEffect(() => { warmLocalReader() }, [])
  const [status, setStatus] = useState<TutorStatus>({ state: 'idle' })
  const opts = useRef(o)
  opts.current = o
  const tutorGen = useRef(0)
  const tutorAbort = useRef<AbortController | null>(null)
  const readAbort = useRef(new Set<AbortController>())
  const readCtl = useRef(new Map<string, AbortController>()) // the in-flight read of each line
  const lineDeadline = useRef(new Map<string, number>()) // when each line's attempt runs out (Date.now() ms)
  const lastEdited = useRef<string | null>(null)
  const anchorRects = useRef(new Map<string, Rect>()) // page-level requests: where on the page the answer belongs
  const [clarifies, setClarifies] = useState<Record<string, PendingClarify>>({})
  const clarifyRef = useRef(clarifies)
  clarifyRef.current = clarifies
  const [stepSession, setStepSession] = useState<StepSessionState | null>(null)
  const stepSessionRef = useRef<StepSessionState | null>(null)
  stepSessionRef.current = stepSession
  // Stop synced speech & close step bar cleanly when switching notebook pages
  useEffect(() => {
    if (stepSessionRef.current && stepSessionRef.current.pageId !== o.pageId) {
      stopSpeaking()
      stepSessionRef.current = null
      setStepSession(null)
    }
  }, [o.pageId])
  const stepAnchorRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null)
  const stepStyleRef = useRef<ReturnType<typeof styleFromRegion> | null>(null)

  const writeOneStepToCanvas = useCallback((sess: StepSessionState, idx: number, optsArg?: { speakIt?: boolean; silent?: boolean }) => {
    const item = sess.steps[idx]
    const now = page()
    if (!item || !now || now.id !== sess.pageId) return null
    const st = stepStyleRef.current ?? { height: 28, width: 2.2, slant: 0, seed: 11 }
    const stepStyle = { ...st, height: st.height * 0.85, seed: st.seed + idx }
    const view = opts.current.visibleArea?.() ?? null
    const maxW = view && view.w >= 240 ? Math.max(240, view.w - 32) : undefined
    const title = idx === 0 && sess.title ? sess.title : ''
    const block = composeLines(title, [item.line], stepStyle, getLibrary(), item.ink ? [item.ink] : undefined, maxW)
    const near = stepAnchorRef.current ?? undefined
    const at = (view ? placeInView(now, block.w, block.h, view, near, 'below') : null)
      ?? placeBlock(now, block.w, block.h, near, 'below')
    const strokes = moveBlock(block, at.x, at.y)
    const bounds = blockBounds({ strokes, w: block.w, h: block.h })
    stepAnchorRef.current = bounds
    const batchId = `${sess.id}:s${idx}`
    const obj: TutorObject = {
      id: batchId,
      requestId: sess.id,
      batchId,
      anchorRegionId: sess.regionId,
      sourceHash: sess.sourceHash,
      createdAt: Date.now(),
      author: 'tutor',
      status: 'active',
      action: { id: batchId, type: 'write_ink', anchorRegionId: sess.regionId, text: item.line, strokes, width: stepStyle.width, purpose: 'content', verified: true, tone: 'nova', colors: block.colors },
      layout: { ...bounds, leader: false },
      caption: item.explain,
    }
    const farX = bounds.x + bounds.w, farY = bounds.y + bounds.h
    if (farX > now.width - 200 || farY > now.height - 200) {
      opts.current.dispatch({ type: 'ensureSize', pageId: now.id, width: Math.ceil((farX + 400) / 400) * 400, height: Math.ceil((farY + 400) / 400) * 400 })
    }
    opts.current.dispatch({ type: 'applyTutorBatch', pageId: now.id, contentRevision: now.contentRevision, batchId, objects: [obj], turns: [], regionScoped: true })
    if (!optsArg?.silent) opts.current.onBatchApplied(1, batchId)
    const spoken = item.checkIn ? `${item.explain} ${item.checkIn}` : item.explain
    if (optsArg?.speakIt !== false && (opts.current.speechEnabled || voiceRepliesOn())) {
      void speak(spoken, `step:${sess.id}:${idx}`)
    }
    return { batchId, spoken }
  }, [])

  const startStepSession = useCallback((args: { id: string; pageId: string; regionId: string; sourceHash: string; title: string; problemText: string; lines: string[]; notes?: string[]; inks?: ('black' | 'blue' | 'red')[]; moves?: ({ find: string; becomes: string } | null)[]; fullExplanation?: string; style: ReturnType<typeof styleFromRegion>; anchorBounds?: Rect; speakNow?: boolean }) => {
    const items = buildStepItems(args.lines, args.notes, args.inks, args.moves, args.fullExplanation)
    if (items.length <= 1) return false
    stopSpeaking()
    stepStyleRef.current = args.style
    stepAnchorRef.current = args.anchorBounds ?? null
    const sess: StepSessionState = {
      id: args.id,
      pageId: args.pageId,
      regionId: args.regionId,
      sourceHash: args.sourceHash,
      title: args.title,
      problemText: args.problemText,
      steps: items,
      current: 0,
      paused: false,
      done: false,
      simplerShown: {},
      lastSpoken: '',
      batchIds: [],
    }
    const wrote = writeOneStepToCanvas(sess, 0, { speakIt: args.speakNow ?? true })
    const updated: StepSessionState = { ...sess, lastSpoken: wrote?.spoken ?? items[0].explain, batchIds: wrote ? [wrote.batchId] : [] }
    stepSessionRef.current = updated
    setStepSession(updated)
    return true
  }, [writeOneStepToCanvas])

  const stepContinue = useCallback(() => {
    const s = stepSessionRef.current
    if (!s || s.done) return
    const nextIdx = s.current + 1
    if (nextIdx >= s.steps.length) {
      const fin = { ...s, done: true, paused: false }
      stepSessionRef.current = fin
      setStepSession(fin)
      return
    }
    const wrote = writeOneStepToCanvas(s, nextIdx, { speakIt: true })
    const upd: StepSessionState = {
      ...s,
      current: nextIdx,
      paused: false,
      done: nextIdx >= s.steps.length - 1,
      lastSpoken: wrote?.spoken ?? s.steps[nextIdx].explain,
      batchIds: wrote ? [...s.batchIds, wrote.batchId] : s.batchIds,
    }
    stepSessionRef.current = upd
    setStepSession(upd)
  }, [writeOneStepToCanvas])

  const stepRepeat = useCallback(() => {
    const s = stepSessionRef.current
    if (!s) return
    const item = s.steps[s.current]
    if (!item) return
    const text = item.checkIn ? `${item.explain} ${item.checkIn}` : item.explain
    void speak(text, `step:${s.id}:${s.current}:r${Date.now()}`)
    const upd = { ...s, paused: false, lastSpoken: text }
    stepSessionRef.current = upd
    setStepSession(upd)
  }, [])

  const stepPause = useCallback(() => {
    const s = stepSessionRef.current
    stopSpeaking()
    if (!s) return
    const upd = { ...s, paused: !s.paused }
    stepSessionRef.current = upd
    setStepSession(upd)
  }, [])

  const stepSimpler = useCallback(() => {
    const s = stepSessionRef.current
    if (!s) return
    const item = s.steps[s.current]
    if (!item) return
    const attempt = s.simplerShown[s.current] ?? 0
    const prevLine = s.current > 0 ? s.steps[s.current - 1].line : s.problemText
    const altText = buildSimplerExplain(item, prevLine, attempt)
    void speak(altText, `step:${s.id}:${s.current}:sim${attempt}`)
    const upd: StepSessionState = {
      ...s,
      paused: false,
      simplerShown: { ...s.simplerShown, [s.current]: attempt + 1 },
      lastSpoken: altText,
    }
    stepSessionRef.current = upd
    setStepSession(upd)
  }, [])

  const stepShowAll = useCallback(() => {
    const s = stepSessionRef.current
    if (!s) return
    stopSpeaking()
    const ids = [...s.batchIds]
    for (let i = s.current + 1; i < s.steps.length; i++) {
      const wrote = writeOneStepToCanvas(s, i, { speakIt: false, silent: true })
      if (wrote) ids.push(wrote.batchId)
    }
    const last = s.steps[s.steps.length - 1]
    const added = Math.max(0, s.steps.length - 1 - s.current)
    if (added > 0) opts.current.onBatchApplied(added, ids[ids.length - 1])
    if (last && (opts.current.speechEnabled || voiceRepliesOn())) {
      void speak(`Showing all remaining steps. Final result: ${last.line}.`, `step:${s.id}:all`)
    }
    const upd: StepSessionState = { ...s, current: s.steps.length - 1, paused: false, done: true, batchIds: ids, lastSpoken: last?.explain ?? s.lastSpoken }
    stepSessionRef.current = upd
    setStepSession(upd)
  }, [writeOneStepToCanvas])

  const stepClose = useCallback(() => {
    stopSpeaking()
    stepSessionRef.current = null
    setStepSession(null)
  }, [])
  const dropClarify = (regionId?: string) => setClarifies((prev) => { if (!regionId) return {}; if (!prev[regionId]) return prev; const n = { ...prev }; delete n[regionId]; return n })
  const solveSeq = useRef(0) // one Full-solution flow at a time: a newer request makes an older one stop before it asks
  // Full solution was asked for, but the reading needed the student's confirmation first: solve as soon as they confirm
  const solveAfterConfirm = useRef(new Set<string>())
  const solveRef = useRef<(regionId: string) => void>(() => undefined)
  const helpCtl = useRef<AbortController | null>(null) // the help request in progress: Stop / a newer request aborts it
  /** One budget per help request: an absolute deadline and a cancellation signal for every stage. */
  const newBudget = (): HelpBudget => {
    helpCtl.current?.abort()
    const c = new AbortController()
    helpCtl.current = c
    return { deadline: Date.now() + TEACHING_DEADLINE_MS, signal: c.signal }
  }
  const extras = useRef(new Map<string, AskExtra>()) // requestId → the question context it was asked with
  const lastTeaching = useRef<{ pageId: string; problemId?: string; currentId?: string; extra?: AskExtra } | null>(null) // follow-ups stay on this
  const speakReplies = useRef(new Set<string>()) // requests asked by voice: answer out loud

  const page = () => opts.current.stateRef.current!.doc.pages[opts.current.pageId]

  const waitPenUp = async () => {
    // never wait forever: a lost "finger up" (phone gestures) must not stop NOVA reading and answering
    const until = Date.now() + 8000
    while (opts.current.penActive.current && Date.now() < until) await new Promise((r) => setTimeout(r, 60))
    opts.current.penActive.current = false
  }

  /** A local reading NOVA may use: store it as accepted and send it to the exact maths engine (same path as cloud readings). */
  const acceptLocal = (pageId: string, regionId: string, sourceHash: string, literal: string, model: string, automatic: boolean) => {
    const p0 = page()
    const prev = p0?.readings[regionId]
    const text = engineText(literal)
    const incomplete = /[=+\-×÷/]$/.test(text)
    opts.current.dispatch({ type: 'setReading', pageId, regionId, reading: { rawText: text, alternatives: [], needsClarification: false, status: incomplete ? 'incomplete' : 'expression',
      state: automatic ? 'accepted' : 'readback_ready', acceptedText: automatic ? text : undefined, sourceHash, interpretationRevision: (prev?.interpretationRevision ?? 0) + 1, model } })
    if (automatic) void react(regionId, sourceHash)
  }

  /** Fast speculative local-only read after a short pen-up pause. Commits early ONLY for clear, complete
   *  `... =` arithmetic lines (status === 'answer') so we never spoil mid-thought writing, flash false-wrong marks
   *  while a student finishes a multi-digit answer, or send half-written ink to the cloud. */
  const tryLocalEarly = useCallback(async (regionId: string): Promise<boolean> => {
    if (!localReaderEnabled() || opts.current.penActive.current) return false
    const p = page()
    const region = p?.regions.find((r) => r.id === regionId)
    if (!p || !region || region.typedId || isTinyRegion(p, region) || chosenOption(p, region)) return false
    const strokes = region.sourceStrokeIds.map((id) => p.strokes.find((s) => s.id === id)?.points).filter((s): s is NonNullable<typeof s> => !!s && s.length > 0)
    if (!strokes.length) return false
    const lr = await readLocally(strokes).catch(() => null)
    if (!lr || opts.current.penActive.current) return false
    const now0 = page(), cur0 = now0?.regions.find((r) => r.id === regionId)
    if (!now0 || now0.id !== p.id || !cur0 || cur0.sourceHash !== region.sourceHash) return false
    if (lr.result.reliable && lr.result.status === 'answer') {
      trace(`${regionId}:${region.sourceHash}`, 'local', { early: true, ms: lr.ms, text: lr.result.literal })
      localCacheRef.current.delete(regionId)
      setLocalPending((prev) => { if (!prev[regionId]) return prev; const n = { ...prev }; delete n[regionId]; return n })
      acceptLocal(p.id, regionId, region.sourceHash, lr.result.literal, 'local-v3g', true)
      return true
    }
    // Cache so the normal pauseMs read reuses this result instead of running the CNN twice on identical ink.
    localCacheRef.current.set(regionId, { sourceHash: region.sourceHash, read: lr })
    return false
  }, [])

  const readRegion = useCallback(async (regionId: string, changedAt: number = Date.now(), budget?: HelpBudget, automatic = true) => {
    const p = page()
    const region = p?.regions.find((r) => r.id === regionId)
    if (!p || !region) return
    if (region.typedId) return // dictated maths is read from its own text, never by handwriting recognition
    // a circled / ticked printed option on a question paper is the student's answer: no model needed
    const opt = chosenOption(p, region)
    if (opt) {
      opts.current.dispatch({ type: 'setReading', pageId: p.id, regionId, reading: { rawText: opt, alternatives: [], needsClarification: false, status: 'expression', state: 'accepted', acceptedText: opt, sourceHash: region.sourceHash, interpretationRevision: 1, model: 'option-circle' } })
      return
    }
    // Automatic reading ignores specks, but an explicit Read/Help action means the student selected this ink.
    if (automatic && isTinyRegion(p, region)) {
      opts.current.dispatch({ type: 'setReading', pageId: p.id, regionId, reading: { rawText: '', alternatives: [], needsClarification: false, status: 'none', state: 'readback_ready', sourceHash: region.sourceHash, interpretationRevision: 0 } })
      return
    }
    const key = `${regionId}:${region.sourceHash}`
    trace(key, 'read-start')
    // 1. NOVA's own reader in the browser (worker). Acts alone only on lines that pass the reliability gate.
    if (localReaderEnabled()) {
      const cached = localCacheRef.current.get(regionId)
      if (cached && cached.sourceHash === region.sourceHash) localCacheRef.current.delete(regionId)
      const strokes = cached && cached.sourceHash === region.sourceHash ? null : region.sourceStrokeIds.map((id) => p.strokes.find((s) => s.id === id)?.points).filter((s): s is NonNullable<typeof s> => !!s && s.length > 0)
      try {
        const lr = cached && cached.sourceHash === region.sourceHash ? cached.read : await readLocally(strokes!)
        trace(key, 'local', { ms: lr.ms, status: lr.result.status, reliable: lr.result.reliable, gate: lr.result.gate.join('; '), text: lr.result.literal })
        const now0 = page(), cur0 = now0?.regions.find((r) => r.id === regionId)
        if (!now0 || now0.id !== p.id || !cur0 || cur0.sourceHash !== region.sourceHash) { trace(key, 'stale-drop'); return }
        if (lr.result.reliable) {
          setLocalPending((prev) => { const n = { ...prev }; delete n[regionId]; return n })
          acceptLocal(p.id, regionId, region.sourceHash, lr.result.literal, 'local-v3g', true)
          return
        }
        setLocalPending((prev) => ({ ...prev, [regionId]: { sourceHash: region.sourceHash, read: lr.result, answers: {} } }))
      } catch (e) {
        trace(key, 'local-fail', { error: (e as Error).message })
      }
    }
    // 2. uncertain / unsupported / local reader unavailable: BharatCode reads the ink crop
    const img = await renderRegion(p, region.sourceStrokeIds, region.bounds, p.docText ? null : opts.current.background.current) // printed paper text is not the student's writing
    trace(key, 'img', { bytes: Math.round(img.png.length * 0.75), w: Math.round(img.crop.w), h: Math.round(img.crop.h) })
    const ctx = makeContext(p, region, p.readings[regionId])
    const ctl = new AbortController()
    readAbort.current.add(ctl)
    readCtl.current.get(regionId)?.abort()
    readCtl.current.set(regionId, ctl)
    // one budget for the whole attempt, counted from the last change to the line (pause and queue included);
    // a help request's own deadline is never exceeded either, and its Stop cancels this read
    const deadline = Math.min(changedAt + INTERACTIVE_DEADLINE_MS, budget?.deadline ?? Infinity)
    if (budget) {
      if (budget.signal.aborted) throw new ApiFailure('CANCELLED', 'Stopped.', false)
      budget.signal.addEventListener('abort', () => ctl.abort(new DOMException('Stopped', 'AbortError')), { once: true })
    }
    lineDeadline.current.set(`${regionId}:${region.sourceHash}`, deadline)
    const left = deadline - Date.now()
    // a deadline is a time-out, not evidence that the provider is busy (a real "busy" reply carries its own message)
    const outOfTime = new DOMException(`No reading came back within NOVA's ${Math.round(INTERACTIVE_DEADLINE_MS / 1000)} s limit (time-out). Your ink is safe — Retry once, or type the expression.`, 'TimeoutError')
    const timer = setTimeout(() => { trace(key, 'deadline'); ctl.abort(outOfTime) }, Math.max(0, left))
    try {
      if (left <= 500) {
        trace(key, 'deadline')
        throw new ApiFailure('TIMEOUT', outOfTime.message, true)
      }
      let res: Awaited<ReturnType<typeof api.recognize>>
      try {
        res = await api.recognize({ context: ctx, regionPng: img.png, regionWidth: Math.round(img.crop.w), regionHeight: Math.round(img.crop.h) }, ctl.signal, deadline - Date.now())
      } catch (e) {
        trace(key, 'rec-fail', { code: (e as ApiFailure)?.code })
        throw e
      }
      trace(key, 'rec-end', { text: res.rawText, ...((res as { _timing?: Record<string, number> })._timing ?? {}) })
      await waitPenUp()
      if (!sameContext(res.context, ctx)) throw new ApiFailure('INVALID_MODEL_OUTPUT', 'Mismatched response.', true)
      const now = page()
      const cur = now?.regions.find((r) => r.id === regionId)
      if (!now || now.id !== ctx.pageId || !cur || cur.sourceHash !== ctx.sourceHash) { trace(key, 'stale-drop'); return } // stale: ink changed, it will be re-read
      // the student already confirmed or corrected this line while the cloud was reading: that answer stands
      const settled = now.readings[regionId]
      if (settled?.state === 'accepted' && settled.sourceHash === ctx.sourceHash && (settled.interpretationRevision ?? 0) > ctx.interpretationRevision) { trace(key, 'stale-drop'); return }
      // Cloud confidence cannot settle an unanswered local symbol question. Ask the student about confusable
      // readings or lost punctuation; never rewrite either transcription from what would make the maths work.
      const lp0 = localRef.current[regionId]
      const local = lp0?.sourceHash === region.sourceHash ? lp0.read : undefined
      const review = cloudReadingReview(local, res.rawText)
      if (review.required) trace(key, 'cross-check', { local: local?.literal ?? '', cloud: res.rawText, reason: review.reasons.join('; ') })
      const needsClarification = res.needsClarification || review.required
      const clear = !needsClarification && res.status !== 'none' && !!res.rawText
      const reading: Reading = {
        rawText: res.rawText,
        alternatives: [...new Set([...res.alternatives, ...(review.required && review.alternative ? [review.alternative] : [])])].filter((s) => s !== res.rawText),
        needsClarification,
        status: res.status,
        state: needsClarification ? 'needs_clarification' : clear ? 'accepted' : 'readback_ready',
        acceptedText: clear ? res.rawText : undefined,
        sourceHash: ctx.sourceHash,
        interpretationRevision: ctx.interpretationRevision + (clear ? 1 : 0),
        model: res.model,
        latencyMs: res.latencyMs,
      }
      opts.current.dispatch({ type: 'setReading', pageId: ctx.pageId, regionId, reading })
      if (!review.required) setLocalPending((prev) => { if (!prev[regionId]) return prev; const n = { ...prev }; delete n[regionId]; return n })
      if (clear) void react(regionId, ctx.sourceHash)
    } catch (e) {
      // the cloud could not read it (busy, timeout, offline, malformed): keep the work usable — NOVA's own reading becomes
      // an editable suggestion; the error and Retry still show
      const lp = localRef.current[regionId]
      if (lp && lp.sourceHash === region.sourceHash && canOfferLocalReading(lp.read) && (e as ApiFailure)?.code !== 'CANCELLED') {
        opts.current.dispatch({ type: 'setReading', pageId: ctx.pageId, regionId, reading: { rawText: lp.read.literal, alternatives: [], needsClarification: false, status: 'expression', state: 'readback_ready', sourceHash: region.sourceHash, interpretationRevision: ctx.interpretationRevision, model: 'local-v3g (suggestion; cloud unavailable)' } })
      }
      throw e
    } finally {
      clearTimeout(timer)
      readAbort.current.delete(ctl)
      if (readCtl.current.get(regionId) === ctl) readCtl.current.delete(regionId)
    }
  }, [])

  /** NOVA's own reaction to a line it just read: write the answer, or mark it ✓ / ✗ (exact maths, no model). */
  const react = useCallback(async (regionId: string, sourceHash: string, force = false, expectText?: string): Promise<boolean> => {
    await waitFor(() => page()?.readings[regionId]?.sourceHash === sourceHash && (expectText === undefined || readingText(page()?.readings[regionId]) === expectText))
    const p = page()
    const region = p?.regions.find((r) => r.id === regionId)
    // only a CONFIRMED reading is ever marked or answered: an unconfirmed suggestion (e.g. NOVA's own reading after the
    // reading service timed out, with "× or x?" still open) must never produce a ✓ / ✗
    const rd = p?.readings[regionId]
    const text = rd?.state === 'accepted' ? readingText(rd) : undefined
    if (!p || !region || region.sourceHash !== sourceHash || !text) return false
    // the interpretation this calculation is for: same ink is not enough — an edited reading is a different question
    const interp = p.readings[regionId]?.interpretationRevision ?? 0
    if (Object.values(opts.current.stateRef.current!.doc.tests ?? {}).some((t) => t.status !== 'finished' && t.pageIds.includes(p.id))) return false // it's a test
    let problemId = p.problemRegionId && p.problemRegionId !== regionId ? p.problemRegionId : undefined
    if (problemId && !force && !isQuestion(text) && !isWorkingStep(p, problemId, region, text)) {
      // a fresh question (somewhere else, or in the same starting form): it is the new problem, solve it
      opts.current.dispatch({ type: 'setProblem', pageId: p.id, regionId })
      problemId = undefined
    }
    const problemText = problemId ? p.readings[problemId]?.acceptedText : undefined
    const problemInterp = problemId ? p.readings[problemId]?.interpretationRevision : undefined
    let res
    const key = `${regionId}:${sourceHash}`
    trace(key, 'auto-start')
    try {
      const diagramPng = await diagramNear(p, region).catch(() => undefined) // geometry: the drawing beside the question
      // a student confirmation (expectText) is a fresh request: the line's own clock may have run out while the reading
      // service was timing out, and confirming must still produce the answer
      const budget = force || expectText !== undefined ? INTERACTIVE_DEADLINE_MS : (lineDeadline.current.get(key) ?? Date.now() + INTERACTIVE_DEADLINE_MS) - Date.now()
      if (budget <= 300) throw new ApiFailure('TIMEOUT', 'Out of time for this line.', true)
      const autoCtl = new AbortController()
      const autoTimer = setTimeout(() => autoCtl.abort(new DOMException('Out of time for this line.', 'TimeoutError')), budget)
      try {
        res = await api.auto({ context: makeContext(p, region, p.readings[regionId]), text, problem: force && !isQuestion(text) ? null : (problemText ?? null), autoAnswer: force || opts.current.autoAnswer, diagramPng }, autoCtl.signal, budget)
      } finally {
        clearTimeout(autoTimer)
      }
      trace(key, 'auto-end', { kind: res.kind, ...((res as { _timing?: Record<string, number> })._timing ?? {}) })
    } catch {
      trace(key, 'auto-fail')
      return false // the reading is still shown; reacting is a bonus
    }
    await waitPenUp()
    const now = page()
    const cur = now?.regions.find((r) => r.id === regionId)
    if (!now || !cur || cur.sourceHash !== sourceHash || res.kind === 'none') return false
    // stale if the student corrected the reading (or the problem it was checked against) while NOVA was calculating
    const rNow = now.readings[regionId]
    const pNow = problemId ? now.readings[problemId] : undefined
    if (readingText(rNow) !== text || (rNow?.interpretationRevision ?? 0) !== interp || (problemId && (pNow?.acceptedText !== problemText || pNow?.interpretationRevision !== problemInterp))) {
      trace(key, 'stale-drop', { reason: 'interpretation changed' })
      return false
    }
    // (the Solve button takes any answer, mark or worked solution NOVA can give)
    // identity includes the interpretation: a corrected reading's answer replaces the earlier one (never sits beside it)
    const id = `auto:${regionId}:${sourceHash}:i${interp}`
    // Worked solutions are shown only when asked for: the Solve button (force) or a request in Ask. Writing "x = ?",
    // "solve …" or an equation by itself gets NOVA's mark and the Solve/Ask buttons, never the solution unasked; the
    // value of an unknown ("x =" under a problem) is held back the same way. Plain arithmetic ("4 + 2 =") is still finished.
    if (!force && (res.kind === 'solution' || (res.kind === 'answer' && problemId && isQuestion(text)))) return false
    // "x =" / "x = ?" (Solve tapped) under a problem NOVA already worked out: just write the value next to the question
    if (res.kind === 'solution' && problemId && isQuestion(text) && res.answer && now.tutorObjects.some((t) => t.anchorRegionId === problemId && t.status === 'active' && t.action.type === 'write_ink' && t.action.purpose === 'completion')) {
      const value = res.answer.includes('=') ? res.answer.split('=').pop()!.trim() : res.answer
      res = { ...res, kind: 'answer', answer: value }
    }
    if (res.kind === 'solution' && res.steps?.length) {
      // the whole worked solution, one step per line, under the student's line in their style
      const style = styleFromRegion(now, cur)
      // older answers for this line are cleared below; everything else NOVA wrote is an obstacle (no overlaps)
      const others = { ...now, tutorObjects: now.tutorObjects.filter((t) => !(t.anchorRegionId === regionId && t.status !== 'active')), regions: now.regions.filter((r) => r.id !== regionId) }
      for (const t of now.tutorObjects) if (t.anchorRegionId === regionId && t.status === 'active' && t.action.type === 'write_ink' && !t.id.startsWith(id)) opts.current.dispatch({ type: 'dismissTutor', pageId: now.id, id: t.id })
      // Synchronized step-by-step tutor loop: write 1 step -> speak 1 step -> pause & check-in (never dump all steps at once).
      if (res.steps.length > 1) {
        const started = startStepSession({
          id,
          pageId: now.id,
          regionId,
          sourceHash,
          title: '',
          problemText: text,
          lines: res.steps,
          notes: res.notes,
          moves: res.moves,
          fullExplanation: res.message ?? undefined,
          style,
          anchorBounds: cur.bounds,
          speakNow: true,
        })
        if (started) return true
      }
      let strokes: [number, number][][]
      let colors: string[] | undefined
      let notesObj: TutorObject | undefined
      // where the student is looking now: under their line if it is in view, else anywhere free in view;
      // only if nothing fits there does it go to the old spot (and the toast + reveal then show where it went)
      const view = opts.current.visibleArea?.() ?? null
      const near = view && intersects(cur.bounds, view) ? cur.bounds : undefined
      const spot = (w: number, h: number) => (view ? placeInView(others, w, h, view, near, 'below') : null) ?? placeBlock(others, w, h, cur.bounds, 'below')
      if (res.moves?.some(Boolean) || res.notes?.some((n) => n && n !== 'answer')) {
        // beginner view: what crossed "=" is red, with an arrow from where it was to where it went, and why
        const st = { ...style, height: style.height * 0.85 }
        const moves = res.steps.map((_, i) => res.moves?.[i] ?? null)
        const notes = res.steps.map((_, i) => res.notes?.[i] ?? '')
        // a question line ("x = ?") is answered from the problem above: arrows start in the problem
        const pr = problemId && isQuestion(text) ? now.regions.find((r) => r.id === problemId) : undefined
        const src = pr && problemText ? { text: problemText, bounds: pr.bounds } : { text, bounds: cur.bounds }
        const gap = style.height * 0.6 // room for the first arrow under the student's line
        const narrow = window.innerWidth < 700 ? window.innerWidth - 90 : undefined // phone: keep the notes on screen
        const probe = composeExplained(res.steps, notes, moves, { text: '', bounds: src.bounds }, { x: 0, y: 0 }, st, getLibrary(), narrow) // size only: no arrow back to the line
        const pos = spot(probe.bounds.w, probe.bounds.h + gap)
        const out = composeExplained(res.steps, notes, moves, src, { x: pos.x, y: pos.y + gap }, st, getLibrary(), narrow)
        strokes = out.strokes
        colors = out.colors
        if (out.notes.strokes.length) {
          const nid = id + ':why'
          notesObj = {
            id: nid, requestId: id, batchId: id, anchorRegionId: regionId, sourceHash, createdAt: Date.now(), author: 'tutor', status: 'active',
            action: { id: nid, type: 'write_ink', anchorRegionId: regionId, text: notes.filter(Boolean).join(' · '), strokes: out.notes.strokes, width: Math.max(1.3, style.width * 0.5), purpose: 'completion', verified: true, tone: 'nova', colors: out.notes.colors },
            layout: { ...blockBounds({ strokes: out.notes.strokes, w: 0, h: 0 }), leader: false },
          }
        }
      } else {
        const maxW = view ? Math.max(240, view.w - 32) : undefined
        const block = composeLines('', res.steps, { ...style, height: style.height * 0.85 }, getLibrary(), undefined, maxW)
        const pos = spot(block.w, block.h)
        strokes = moveBlock(block, pos.x, pos.y)
      }
      const obj: TutorObject = {
        id, requestId: id, batchId: id, anchorRegionId: regionId, sourceHash, createdAt: Date.now(), author: 'tutor', status: 'active',
        action: { id, type: 'write_ink', anchorRegionId: regionId, text: res.steps.join('\n'), strokes, width: style.width, purpose: 'completion', verified: true, tone: 'nova', colors },
        layout: { ...blockBounds({ strokes, w: 0, h: 0 }), leader: false },
        caption: res.message ?? undefined,
      }
      opts.current.dispatch({ type: 'applyTutorBatch', pageId: now.id, contentRevision: now.contentRevision, batchId: id, objects: notesObj ? [obj, notesObj] : [obj], turns: [], regionScoped: true })
      opts.current.onBatchApplied(notesObj ? 2 : 1, id) // Undo, and if it is not fully in view: "continues…" + Show on page
      return true
    }
    const mark = res.kind === 'mark'
    const good = res.verdict === 'correct' || res.verdict === 'equivalent' || res.verdict === 'solved'
    const inkText = mark ? (good ? '✓' : '✗') : (res.answer ?? '')
    if (!inkText) return false
    const ink = placeInk(now, cur, inkText, 'after', getLibrary())
    const obj: TutorObject = {
      id, requestId: id, batchId: id, anchorRegionId: regionId, sourceHash, createdAt: Date.now(), author: 'tutor', status: 'active',
      action: { id, type: 'write_ink', anchorRegionId: regionId, text: inkText, strokes: ink.strokes, width: ink.width * (mark ? 1.15 : 1), purpose: mark ? 'mark' : 'answer', verified: true, tone: mark ? (good ? 'correct' : 'wrong') : 'nova' },
      layout: { ...ink.bounds, leader: false },
      caption: res.message ?? undefined,
    }
    opts.current.dispatch({ type: 'applyTutorBatch', pageId: now.id, contentRevision: now.contentRevision, batchId: id, objects: [obj], turns: [], regionScoped: true })
    trace(key, 'ink', { text: inkText })
    if (mark) {
      const status = (res.verdict === 'none' ? 'unsupported' : res.verdict) as NonNullable<Reading['check']>['status']
      opts.current.dispatch({ type: 'setCheck', pageId: now.id, regionId, sourceHash, check: { status, message: res.message ?? '', againstProblemId: problemId ?? regionId, problemText: problemText ?? text } })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    return true
  }, [])

  const scheduler = useMemo(
    () =>
      new RecognitionScheduler({
        localPauseMs: 650,
        runLocal: tryLocalEarly,
        run: (id, auto, changedAt, budget) => readRegion(id, changedAt, budget, auto),
        cancel: (id) => readCtl.current.get(id)?.abort(new DOMException('replaced', 'AbortError')),
        isFresh: (id) => {
          const pg = page()
          const r = pg?.regions.find((x) => x.id === id)
          return !!r && pg?.readings[id]?.sourceHash === r.sourceHash
        },
        onPhase: (id, phase, error) =>
          setPhases((prev) => {
            const next = { ...prev }
            if (phase) next[id] = { phase, error, since: phase === prev[id]?.phase ? prev[id]?.since : Date.now() }
            else delete next[id]
            return next
          }),
        onCapReached: () => opts.current.onCapReached(),
      }),
    [readRegion, tryLocalEarly],
  )

  useEffect(() => {
    scheduler.assist = o.assist
  }, [o.assist, scheduler])

  // page switch / unmount: cancel everything; nothing older may apply or speak
  useEffect(() => {
    const aborts = readAbort.current
    return () => {
      scheduler.dispose()
      tutorGen.current++
      tutorAbort.current?.abort()
      aborts.forEach((c) => c.abort())
      localCacheRef.current.clear()
      stopSpeaking()
      setPhases({})
      setStatus({ state: 'idle' })
    }
  }, [o.pageId, scheduler])

  const contentChanged = useCallback(
    (regionId: string | null) => {
      if (regionId) lastEdited.current = regionId
      // any student edit invalidates in-flight tutor work for this page and stops speech
      if (tutorGen.current && status.state === 'working') setStatus({ state: 'notice', message: 'Your page changed, so NOVA stopped that answer. Ask again when ready.' })
      tutorGen.current++
      tutorAbort.current?.abort()
      stopSpeaking()
      if (regionId) {
        localCacheRef.current.delete(regionId)
        scheduler.contentChanged(regionId)
      }
    },
    [scheduler, status.state],
  )

  const readNow = useCallback(
    async (regionId: string, budget?: HelpBudget) => {
      try {
        await scheduler.readNow(regionId, budget)
      } catch (e) {
        if (e instanceof BudgetError) throw new ApiFailure(e.code, e.code === 'TIMEOUT' ? `NOVA couldn't read this answer within the ${Math.round(TEACHING_DEADLINE_MS / 1000)} s help limit. Your ink is safe.` : 'Stopped.', e.code === 'TIMEOUT')
        if (budget && e instanceof ApiFailure && e.code === 'CANCELLED') throw e // a stopped help request stops here
        if (!(e instanceof ApiFailure && e.code === 'CANCELLED')) throw e
      }
    },
    [scheduler],
  )

  /** Ensure a fresh reading exists for a region (explicit flush). */
  const ensureReading = async (regionId: string, budget?: HelpBudget) => {
    const p = page()
    const region = p.regions.find((r) => r.id === regionId)
    if (!region) return undefined
    const r = p.readings[regionId]
    if (r && r.sourceHash === region.sourceHash) return r
    await readNow(regionId, budget)
    // let the dispatched reading reach state before anyone decides based on it (bounded by the help budget too)
    const left = budget ? Math.max(0, Math.min(1500, budget.deadline - Date.now())) : 1500
    await waitFor(() => {
      const cur = page().regions.find((x) => x.id === regionId)
      return !cur || page().readings[regionId]?.sourceHash === cur.sourceHash
    }, left)
    return page().readings[regionId]
  }

  const pickCurrent = (p: Page, selected: string | null): string | undefined => {
    if (selected && selected !== p.problemRegionId && p.regions.some((r) => r.id === selected)) return selected
    const work = p.regions.filter((r) => r.id !== p.problemRegionId)
    if (lastEdited.current && work.some((r) => r.id === lastEdited.current)) return lastEdited.current
    const problem = p.regions.find((r) => r.id === p.problemRegionId)
    const below = work.filter((r) => !problem || r.bounds.y > problem.bounds.y).sort((a, b) => a.bounds.y - b.bounds.y)
    return below[below.length - 1]?.id
  }

  const acksShown = useRef(new Set<string>()) // lesson answers already given NOVA's instant verdict (never twice)
  const ask = useCallback(
    async (intent: Intent, question: string, selectedRegionId: string | null, extra0?: AskExtra) => {
      let extra = extra0
      const gen = ++tutorGen.current
      solveSeq.current++ // any newer help request supersedes a Full-solution flow still preparing
      tutorAbort.current?.abort()
      // the clock started when the student pressed the button (a Full-solution flow passes its budget on)
      const budget = extra?.budget && !extra.budget.signal.aborted && helpCtl.current?.signal === extra.budget.signal ? extra.budget : newBudget()
      const helpDeadline = budget.deadline
      // ---- live lesson: the lesson's own conversation, one bounded request, diagrams on the page
      if (intent === 'teach' && extra?.lesson) {
        const key = `lesson:${extra.lesson.id}`
        const lessonState = loadLessonState(extra.lesson.id)
        // an answer to a question whose key NOVA verified: show NOVA's exact verdict now (no model call), once per question;
        // the teaching continuation follows from the one model call
        let acked = false
        const pending = lessonState?.pending_question
        const ackId = `${extra.lesson.id}|${pending}`
        if (pending && lessonState?.key_verified === 'yes' && !acksShown.current.has(ackId)) {
          const t0 = performance.now()
          const ac = new AbortController()
          const timer = setTimeout(() => ac.abort(), 1500)
          budget.signal.addEventListener('abort', () => ac.abort(), { once: true })
          const v = await api.lessonCheck({ state: lessonState, reply: question.slice(0, 1200), exam: extra.exam ?? null }, ac.signal).catch(() => null)
          clearTimeout(timer)
          // a newer question, a topic switch or a stop since: this verdict belongs to nothing on screen any more
          if (gen !== tutorGen.current || budget.signal.aborted || loadLessonState(extra.lesson.id)?.pending_question !== pending) return
          if (v?.verdict && v.text) {
            acksShown.current.add(ackId)
            acked = true
            const p1 = page()
            opts.current.dispatch({ type: 'addTurns', pageId: p1.id, turns: [{ role: 'student', text: question, at: Date.now(), problemId: key }, { role: 'tutor', text: v.text, at: Date.now(), problemId: key }] })
            trace(`ack:${ackId}`, 'lesson-ack', { verdict: v.verdict, ms: Math.round(performance.now() - t0) })
          }
        }
        const pL = page()
        const ctxL: RequestContext = { requestId: uuid(), pageId: pL.id, contentRevision: pL.contentRevision, regionId: 'page', sourceHash: `rev${pL.contentRevision}`, selectionRevision: pL.selectionRevision, interpretationRevision: 0 }
        const payloadL: TutorPayload = {
          context: ctxL, intent: 'teach', question: question.slice(0, 1200), lesson: { ...extra.lesson, state: lessonState, acknowledged: acked },
          problem: null, current: null, plotExpression: null, exam: extra.exam ?? null, regionIds: [], pageLines: [],
          history: pL.history.filter((t) => t.problemId === key).slice(-10).map((t) => ({ role: t.role, text: t.text.slice(0, 600) })),
        }
        if (extra.anchorRect) anchorRects.current.set(ctxL.requestId, extra.anchorRect)
        if (extra.speak) speakReplies.current.add(ctxL.requestId)
        extras.current.set(ctxL.requestId, { ...extra, historyKey: key, acked })
        setStatus({ state: 'working', message: 'NOVA is preparing the next step…' })
        await send(payloadL, gen, {}, key, helpDeadline, budget.signal)
        return
      }
      if (selectedRegionId) dropClarify(selectedRegionId)
      stopSpeaking()
      const p0 = page()
      const sel = selectedRegionId && p0.regions.some((r) => r.id === selectedRegionId) ? selectedRegionId : null
      setStatus({ state: 'working', anchorRegionId: sel ?? p0.problemRegionId, message: 'Reading your work…' })
      // Retry repeats exactly this request: same question, same student work, same teaching mode (a fresh budget)
      const again = () => void ask(intent, question, selectedRegionId, extra0 ? { ...extra0, budget: undefined } : undefined)
      const fail = (e: unknown, anchorRegionId?: string) => {
        if (gen !== tutorGen.current) return
        const f = e instanceof ApiFailure ? e : new ApiFailure('READ_FAILED', 'Could not read the page.', true)
        if (f.code === 'CANCELLED') return setStatus({ state: 'idle' })
        // the selected answer could not be read: keep the ink and the question; offer typing it, and (where the test
        // rules allow) explaining the printed question instead of reviewing the unreadable answer
        const ex = extra?.exam
        const alt = ex && intent !== 'check' ? {
          label: `Explain question ${ex.number} (not my answer)`,
          run: () => void ask(ex.reveal ? 'explain' : 'hint', `Explain what question ${ex.number} is asking. Don't review my answer.`, null, { ...extra!, workRegionId: undefined, budget: undefined }),
        } : undefined
        setStatus({ state: 'error', message: f.message, retryable: f.retryable, retry: again, anchorRegionId, edit: anchorRegionId, alt, question: ex ? `Question ${ex.number}` : undefined })
      }
      try {
        if (sel) await ensureReading(sel, budget)
      } catch (e) {
        return fail(e, sel ?? undefined)
      }
      if (gen !== tutorGen.current) return
      // decide which lines the request is about
      const p1 = page()
      const selText = sel ? readingText(p1.readings[sel]) : undefined
      let problemId: string | undefined
      let currentId: string | undefined
      let followUp = false
      if (!extra?.exam && intent === 'ask' && !sel && FOLLOW_UP.test(question) && lastTeaching.current?.pageId === p1.id && lastTeaching.current.extra?.exam) {
        extra = { ...lastTeaching.current.extra, speak: extra?.speak } // follow-up on a printed question: same question, same work
      }
      if (extra?.exam) {
        // a printed question: the student's latest working under it (if any) is the current step
        const w = extra.workRegionId
        if (w && p1.regions.some((r) => r.id === w)) currentId = w
      } else if (intent === 'ask' && !sel && FOLLOW_UP.test(question) && lastTeaching.current?.pageId === p1.id) {
        // "I still don't understand" / "why?": the same question as the last teaching turn, even if another line was written since
        const lt = lastTeaching.current
        followUp = true
        if (lt.extra?.exam && !extra?.exam) extra = { ...lt.extra, speak: extra?.speak } // "Why?" on a printed question stays on it
        problemId = lt.problemId && p1.regions.some((r) => r.id === lt.problemId) ? lt.problemId : undefined
        currentId = lt.currentId && p1.regions.some((r) => r.id === lt.currentId) ? lt.currentId : undefined
      } else if (intent === 'ask' && !sel) {
        // a typed/spoken question with nothing selected: ground it in the page's problem and the latest working, if any
        // (the tutor answers off-topic questions directly and ignores this context)
        problemId = p1.problemRegionId && p1.regions.some((r) => r.id === p1.problemRegionId) ? p1.problemRegionId : undefined
        currentId = pickCurrent(p1, null)
        if (currentId === problemId) currentId = undefined
        if (!problemId && currentId) {
          problemId = currentId
          currentId = undefined
        }
      } else if (intent === 'plot' || intent === 'solve') {
        currentId = sel ?? pickCurrent(p1, null)
      } else if (sel && (sel === p1.problemRegionId || p1.regions.some((r) => r.id === sel && r.typedId) || (selText && !isEquationInX(selText)))) {
        problemId = sel // the problem itself, a dictated question (always its own problem), or a stand-alone line
      } else {
        problemId = p1.problemRegionId ?? sel ?? undefined
        currentId = pickCurrent(p1, sel)
        if (currentId === problemId) currentId = undefined
        if (!sel && currentId && !problemId) {
          problemId = currentId
          currentId = undefined
        }
      }
      const anchorId = currentId ?? problemId
      if (intent !== 'plot' && intent !== 'check') lastTeaching.current = { pageId: p1.id, problemId, currentId, extra: extra?.exam ? { exam: extra.exam, anchorRect: extra.anchorRect, workRegionId: extra.workRegionId, historyKey: extra.historyKey } : undefined }
      if (!anchorId && !question.trim()) {
        setStatus({ state: 'notice', message: 'Write something first, or select a line, then ask.' })
        return
      }
      setStatus({ state: 'working', anchorRegionId: anchorId, message: 'Reading your work…' })
      try {
        if (problemId) await ensureReading(problemId, budget)
        if (currentId) await ensureReading(currentId, budget)
      } catch (e) {
        return fail(e, anchorId)
      }
      if (budget.signal.aborted) return // Stop: no request may start after cancellation
      if (budget.deadline <= Date.now()) return fail(new ApiFailure('TIMEOUT', `NOVA couldn't finish within the ${Math.round(TEACHING_DEADLINE_MS / 1000)} s help limit. Your ink is safe.`, true), anchorId)
      if (gen !== tutorGen.current) return
      const needsAccept = intent === 'check' || intent === 'complete' || intent === 'plot' || intent === 'solve'
      for (const id of [problemId, currentId]) {
        if (!id) continue
        const r = page().readings[id]
        if (!r || r.status === 'none' || !readingText(r)) {
          // the selected answer is unreadable: ask about THAT answer (type it), never switch to another question
          const ex = extra?.exam
          setStatus({ state: 'notice', message: 'NOVA could not read this answer. Type what you wrote so NOVA can help with it.', anchorRegionId: id, edit: id, question: ex ? `Question ${ex.number}` : undefined,
            alt: ex && intent !== 'check' ? { label: `Explain question ${ex.number} (not my answer)`, run: () => void ask(ex.reveal ? 'explain' : 'hint', `Explain what question ${ex.number} is asking. Don't review my answer.`, null, { ...extra!, workRegionId: undefined, budget: undefined }) } : undefined })
          return
        }
        if (r.state === 'needs_clarification') {
          setStatus({ state: 'notice', message: 'Pick what you wrote from the choices under the line first.', anchorRegionId: id, edit: id })
          return
        }
        if (needsAccept && r.state !== 'accepted') {
          // an explicit Check / Next step / Graph confirms the displayed (clear) reading
          opts.current.dispatch({ type: 'acceptReading', pageId: opts.current.pageId, regionId: id, text: r.rawText })
          await waitFor(() => page().readings[id]?.state === 'accepted')
        }
      }
      if (gen !== tutorGen.current) return
      const p = page()
      const pr = problemId ? p.readings[problemId] : undefined
      const cr = currentId ? p.readings[currentId] : undefined
      const anchor = anchorId ? p.regions.find((r) => r.id === anchorId) : undefined
      const ctx: RequestContext = anchor
        ? makeContext(p, anchor, cr ?? pr)
        : { requestId: uuid(), pageId: p.id, contentRevision: p.contentRevision, regionId: 'page', sourceHash: `rev${p.contentRevision}`, selectionRevision: p.selectionRevision, interpretationRevision: 0 }
      // a printed question's history is its own (keyed by its id): turns of other questions never leak in
      const historyKey = extra?.historyKey ?? (extra?.exam?.id ? `q:${extra.exam.id}` : problemId)
      const history = p.history
        .filter((t) => t.problemId === historyKey)
        .slice(-6)
        .map((t) => ({ role: t.role, text: t.text.slice(0, 600) }))
      const savedLevel = (() => { try { const v = localStorage.getItem('nova.level'); return v === 'intermediate' || v === 'advanced' ? v : 'beginner' } catch { return 'beginner' as const } })()
      const savedLang = (() => { try { const v = localStorage.getItem('nova.voiceLang'); return v === 'hi' || v === 'hinglish' ? v : 'en' } catch { return 'en' as const } })()
      const savedMode = (() => { try { return localStorage.getItem('nova.teachMode') === 'solve' ? 'solve' : 'learn' } catch { return 'learn' as const } })()
      const payload: TutorPayload = {
        context: ctx,
        intent,
        question: question.slice(0, 1200),
        problem: problemId && pr ? { regionId: problemId, text: readingText(pr)!.slice(0, 160), accepted: pr.state === 'accepted' } : null,
        current: currentId && cr ? { regionId: currentId, text: readingText(cr)!.slice(0, 160), accepted: cr.state === 'accepted' } : null,
        history,
        plotExpression: intent === 'plot' && cr ? readingText(cr)!.slice(0, 200) : null,
        exam: extra?.exam ?? null,
        regionIds: p.regions.map((r) => r.id).slice(0, 20),
        level: savedLevel,
        language: savedLang,
        teachMode: savedMode,
        // an anchored follow-up is about its question only: other lines on the page must not pull it elsewhere
        pageLines: [...p.regions].filter((r) => !followUp || (!problemId && !currentId) || r.id === problemId || r.id === currentId)
          .sort((a, b) => a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x)
          .map((r) => ({ regionId: r.id, text: (readingText(p.readings[r.id]) ?? '').slice(0, 160), accepted: p.readings[r.id]?.state === 'accepted' }))
          .filter((l) => l.text)
          .slice(0, 30),
      }
      const interp = { p: pr?.interpretationRevision, c: cr?.interpretationRevision }
      if (extra?.anchorRect) anchorRects.current.set(ctx.requestId, extra.anchorRect)
      if (extra?.speak) speakReplies.current.add(ctx.requestId)
      extras.current.set(ctx.requestId, { ...extra, historyKey })
      trace(ctx.requestId, 'help-start', { intent, exam: extra?.exam?.number ?? null })
      await send(payload, gen, interp, historyKey, helpDeadline, budget.signal)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  )

  const send = async (payload: TutorPayload, gen: number, interp: { p?: number; c?: number }, problemId?: string, deadline: number = Date.now() + TEACHING_DEADLINE_MS, stop?: AbortSignal) => {
    if (stop?.aborted) return
    const ctl = new AbortController()
    tutorAbort.current = ctl
    stop?.addEventListener('abort', () => ctl.abort(new DOMException('Stopped', 'AbortError')), { once: true })
    setStatus({ state: 'working', anchorRegionId: payload.context.regionId, message: 'NOVA is thinking…' })
    let res: TutorResult
    // ONE deadline for the whole help request (reading the line + teaching): the tutor gets only what is left
    // what is left of the ONE help deadline — never extended (an expired request is not sent)
    const budget = deadline - Date.now()
    if (budget <= 0) {
      setStatus({ state: 'error', message: `NOVA couldn't finish within the ${Math.round(TEACHING_DEADLINE_MS / 1000)} s help limit. Your work is safe — try again.`, retryable: true, anchorRegionId: payload.context.regionId })
      return
    }
    const timer = setTimeout(() => ctl.abort(new DOMException(`NOVA couldn't answer in ${Math.round(TEACHING_DEADLINE_MS / 1000)} s. Your work is safe — try again, or ask a shorter question.`, 'TimeoutError')), budget)
    try {
      res = await api.tutor(payload, ctl.signal, budget)
    } catch (e) {
      clearTimeout(timer)
      if (gen !== tutorGen.current) return
      const f = e instanceof ApiFailure ? e : new ApiFailure('UNKNOWN', 'Something went wrong.', true)
      if (f.code === 'CANCELLED') return
      // retry re-sends the SAME requestId + payload: the server joins/reuses and the client dedupes action ids
      setStatus({ state: f.retryable ? 'error' : 'notice', message: f.message, retryable: f.retryable, retry: f.retryable ? () => void send(payload, (tutorGen.current = tutorGen.current + 1), interp, problemId) : undefined, anchorRegionId: payload.context.regionId })
      return
    }
    clearTimeout(timer)
    await waitPenUp()
    const p = page()
    const ctx = payload.context
    const stale =
      gen !== tutorGen.current ||
      !p ||
      p.id !== ctx.pageId ||
      !sameContext(res.context, ctx) ||
      p.contentRevision !== ctx.contentRevision ||
      (payload.problem && p.readings[payload.problem.regionId]?.interpretationRevision !== interp.p) ||
      (payload.current && p.readings[payload.current.regionId]?.interpretationRevision !== interp.c)
    if (stale) {
      if (gen === tutorGen.current) setStatus({ state: 'notice', message: 'Your page changed while NOVA was answering, so that answer was discarded. Ask again.' })
      return
    }
    apply(p, payload, res, problemId)
    setStatus({ state: 'idle' })
  }

  const apply = (p: Page, payload: TutorPayload, res: TutorResult, problemId?: string) => {
    const ctx = payload.context
    trace(ctx.requestId, 'help-reply', { ms: res.latencyMs, clarify: !!res.clarify })
    const ex = extras.current.get(ctx.requestId)
    extras.current.delete(ctx.requestId)
    const lessonId = payload.intent === 'teach' ? payload.lesson?.id : undefined
    if (lessonId && res.lesson?.state) saveLessonState(lessonId, res.lesson.state) // concept / example / pending question
    if (res.clarify && !res.actions.length) {
      const target = p.regions.find((r) => r.id === res.clarify!.regionId)
      if (!target) return
      trace(ctx.requestId, 'clarify', { kind: res.clarify.kind })
      setClarifies((prev) => ({ ...prev, [target.id]: { ...res.clarify!, intent: payload.intent as Intent, question0: payload.question, sourceHash: target.sourceHash, exam: ex?.exam, anchorRect: ex?.anchorRect, workRegionId: ex?.workRegionId } }))
      opts.current.dispatch({ type: 'addTurns', pageId: p.id, turns: [{ role: 'student', text: payload.question || intentLabel(payload.intent), at: Date.now(), problemId }, { role: 'tutor', text: res.explanation, at: Date.now(), problemId }] })
      return
    }
    // in exam mode NOVA circles the question itself; the model's own highlights would point at the wrong lines
    const actions: TutorAction[] = payload.exam ? res.actions.filter((a) => a.type !== 'highlight_region') : [...res.actions]
    const hasNote = actions.some((a) => a.type === 'add_note' || a.type === 'speak')
    // the explanation rides on the main visual (graph / equation) as its caption; otherwise it becomes a note
    const visual = actions.find((a) => a.type === 'write_equation' || a.type === 'plot_function')
    const pageLevel = ctx.regionId === 'page'
    // the page gets the focused point; the next step and the longer explanation live in the chat
    const noteText = res.note || res.explanation
    if (noteText && !hasNote && !visual && !pageLevel && !actions.some((a) => a.type === 'write_lines' || a.type === 'write_table' || a.type === 'draw_figure')) actions.unshift({ id: `${ctx.requestId}:x`, type: 'add_note', anchorRegionId: ctx.regionId, text: noteText })
    const existing = new Set(p.tutorObjects.map((t) => t.id))
    const fresh = actions.filter((a, i) => !existing.has(a.id) && actions.findIndex((b) => b.id === a.id) === i)
    const regionById = new Map(p.regions.map((r) => [r.id, r]))
    // verified completions (Next step / Solve) are written in handwriting instead of a typed card
    const inked = new Map<string, ReturnType<typeof placeInk>>()
    for (let k = 0; k < fresh.length; k++) {
      const a = fresh[k]
      if (a.type !== 'write_equation' || a.purpose !== 'completion' || !a.verified) continue
      const region = regionById.get(a.anchorRegionId) ?? regionById.get(ctx.regionId)
      if (!region) continue
      const lineText = readingText(p.readings[region.id])?.trim() ?? ''
      const finishing = lineText.endsWith('=') && a.expression.replace(/\s+/g, '').startsWith(lineText.replace(/\s+/g, ''))
      const text = finishing ? a.expression.slice(a.expression.lastIndexOf('=') + 1).trim() : a.expression
      const ink = placeInk(p, region, text, finishing ? 'after' : 'below', getLibrary())
      fresh[k] = { id: a.id, type: 'write_ink', anchorRegionId: region.id, text, strokes: ink.strokes, width: ink.width, purpose: 'completion', verified: true, tone: 'nova' }
      inked.set(a.id, ink)
    }
    const lastRegion = [...p.regions].sort((a, b) => b.createdAt - a.createdAt)[0]
    const baseStyle = lastRegion ? styleFromRegion(p, lastRegion) : { height: 40, slant: 0.08, width: 3.2, seed: 5 }
    const contentStyle = { ...baseStyle, height: Math.max(24, Math.min(36, baseStyle.height * 0.58)), width: Math.max(2.2, baseStyle.width * 0.8) }
    // one live reply: the cards of NOVA's earlier replies give way to this one (the chat keeps them all);
    // handwriting NOVA wrote (answers, marks, solutions, tables) stays
    const CARD = new Set(['add_note', 'speak', 'draw_groups', 'highlight_region', 'write_equation'])
    const replyCards = (t: TutorObject) => t.status === 'active' && CARD.has(t.action.type) && !(t.action.type === 'write_equation' && t.action.purpose === 'completion') && !t.id.startsWith('auto:') && !t.id.startsWith('mark:')
    const retiring = fresh.some((a) => CARD.has(a.type)) ? p.tutorObjects.filter(replyCards).map((t) => t.id) : []
    // a lesson keeps ONE current diagram: its new diagram replaces the previous one (no pile of cards)
    if (lessonId && fresh.length) for (const t of p.tutorObjects) if (t.lesson === lessonId && t.status === 'active' && !retiring.includes(t.id)) retiring.push(t.id)
    // a different lesson's diagram is never presented as this lesson's visual (even when this turn draws nothing)
    if (lessonId) for (const t of p.tutorObjects) if (t.lesson && t.lesson !== lessonId && t.status === 'active' && !retiring.includes(t.id)) retiring.push(t.id)
    // a new example that could not be drawn: the old picture no longer matches the words, so it goes too
    if (lessonId && !fresh.length && res.lesson?.diagram === 'rejected') for (const t of p.tutorObjects) if (t.lesson === lessonId && t.status === 'active' && !retiring.includes(t.id)) retiring.push(t.id)
    const pending = { ...p, tutorObjects: p.tutorObjects.filter((t) => !retiring.includes(t.id)) }
    const replaced: string[] = [...retiring]
    // where the student is looking NOW (the reply may arrive after panning / zooming): new writing goes there
    const view = opts.current.visibleArea?.() ?? null
    const sourceOf = (id: string) => (id !== 'page' ? regionById.get(id)?.bounds : anchorRects.current.get(ctx.requestId))
    const seen = (r?: Rect) => !!r && !!view && intersects(r, view)
    // an answer written away from its question names the question (its ownership never changes)
    const srcRegion = regionById.get(ctx.regionId) ?? (problemId ? regionById.get(problemId) : undefined)
    const srcText = srcRegion ? readingText(p.readings[srcRegion.id]) : null
    const refText = ex?.exam ? `Question ${ex.exam.number}` : srcText ? `For ${srcText.length > 32 ? srcText.slice(0, 31) + '…' : srcText}` : null
    const offscreen = (id: string) => !!view && !!sourceOf(id) && !seen(sourceOf(id))
    const held = new Map<string, { a: TutorAction; block?: Block }>()
    let prev: Rect | undefined // the block just written: the next one goes under it (explanation + diagram together)
    for (let k = 0; k < fresh.length; k++) {
      let a = fresh[k]
      if (a.type !== 'write_lines' && a.type !== 'write_table' && a.type !== 'draw_figure') continue
      // Multi-line solution from tutor -> synchronized 1-step-at-a-time write -> speak -> check-in loop!
      if (a.type === 'write_lines' && a.lines.length > 1 && payload.intent !== 'hint') {
        const src0 = sourceOf(a.anchorRegionId)
        const started = startStepSession({
          id: `${ctx.requestId}:${k}`,
          pageId: p.id,
          regionId: a.anchorRegionId === 'page' ? ctx.regionId : a.anchorRegionId,
          sourceHash: regionById.get(a.anchorRegionId)?.sourceHash ?? ctx.sourceHash,
          title: refText && offscreen(a.anchorRegionId) ? (a.title ? `${refText}: ${a.title}` : refText) : a.title,
          problemText: srcText ?? payload.current?.text ?? payload.problem?.text ?? '',
          lines: a.lines,
          inks: a.inks,
          fullExplanation: res.explanation,
          style: contentStyle,
          anchorBounds: prev ?? (seen(src0) ? src0 : undefined),
          speakNow: true,
        })
        if (started) {
          fresh.splice(k, 1)
          k--
          continue
        }
      }
      if (refText && offscreen(a.anchorRegionId)) a = { ...a, title: a.title ? `${refText}: ${a.title}` : refText }
      const lines = (maxW?: number) => composeLines(a.title, (a as Extract<TutorAction, { type: 'write_lines' }>).lines, { ...contentStyle, seed: contentStyle.seed + k }, getLibrary(), (a as Extract<TutorAction, { type: 'write_lines' }>).inks, maxW)
      let block = a.type === 'draw_figure'
        ? composeFigure(a, { ...contentStyle, seed: contentStyle.seed + k }, getLibrary())
        : a.type === 'write_table'
        ? composeTable(a.title, a.header, a.rows, { ...contentStyle, seed: contentStyle.seed + k }, getLibrary())
        : lines(view && view.w >= 220 ? view.w : undefined) // never wrapped narrower than a readable column (a zoomed-in view holds it instead)
      const src = sourceOf(a.anchorRegionId)
      let at: { x: number; y: number } | null
      if (view) {
        const near = prev ?? (seen(src) ? src : undefined)
        at = placeInView(pending, block.w, block.h, view, near, 'below')
        // the free space in view is a narrower column (beside an imported sheet, between notes): wrap the lines to it
        for (let f = 0.6; !at && a.type === 'write_lines' && view.w * f >= 220; f -= 0.15) {
          block = lines(view.w * f)
          at = placeInView(pending, block.w, block.h, view, near, 'below')
        }
        if (!at) { held.set(a.id, { a, block }); continue }
      } else at = placeBlock(pending, block.w, block.h, src, 'below')
      if (a.type === 'write_table') {
        const old = [...pending.tutorObjects].reverse().find((t) => t.status === 'active' && t.action.type === 'write_ink' && t.action.purpose === 'content' && t.action.text.includes(' | '))
        if (old && (!view || intersects(old.layout, view))) {
          replaced.push(old.id)
          pending.tutorObjects = pending.tutorObjects.filter((t) => t.id !== old.id)
          // same spot as the table it replaces (its "right of" candidate is exactly the old top-left corner)
          at = view ? placeInView(pending, block.w, block.h, view, { x: old.layout.x - 60, y: old.layout.y, w: 0, h: 0 }) ?? at : placeBlock(pending, block.w, block.h, { x: old.layout.x - 60, y: old.layout.y, w: 0, h: 0 })
        }
      }
      const strokes = moveBlock(block, at.x, at.y)
      const bounds = blockBounds({ strokes, w: block.w, h: block.h })
      const text = a.type === 'draw_figure' ? figureText(a) : a.type === 'write_table' ? [a.header.join(' | '), ...a.rows.map((r) => r.join(' | '))].join('\n') : a.lines.join('\n')
      fresh[k] = { id: a.id, type: 'write_ink', anchorRegionId: 'page', text, strokes, width: contentStyle.width, purpose: 'content', verified: a.type === 'draw_figure' ? true : a.type === 'write_table' ? a.unverifiedCells === 0 : a.verified.every(Boolean), tone: 'nova', colors: block.colors }
      inked.set(a.id, { strokes, width: contentStyle.width, bounds })
      pending.tutorObjects.push({ id: a.id, layout: { ...bounds, leader: false }, status: 'active', action: fresh[k] } as TutorObject)
      prev = bounds
    }
    const pageAnchor = anchorRects.current.get(ctx.requestId)
    const cards = fresh.filter((a) => !inked.has(a.id) && !held.has(a.id)).map((a) =>
      refText && a.type === 'add_note' && offscreen(a.anchorRegionId) ? { ...a, text: `${refText}: ${a.text}` } : a)
    const layout = placeBatch(pending, cards, (id) => regionById.get(id)?.bounds ?? (id === 'page' ? pageAnchor : undefined), view ?? undefined)
    for (const a of cards) if (view && !layout.has(a.id)) held.set(a.id, { a })
    for (const [id, ink] of inked) layout.set(id, { ...ink.bounds, leader: false })
    const byId = new Map(cards.map((a) => [a.id, a]))
    const toObject = (a: TutorAction, lay: Rect & { leader: boolean }, batch: string): TutorObject => {
      const anchorId = regionById.has(a.anchorRegionId) || a.anchorRegionId === 'page' ? a.anchorRegionId : ctx.regionId
      return {
        id: a.id, requestId: ctx.requestId, batchId: batch, anchorRegionId: anchorId,
        sourceHash: regionById.get(anchorId)?.sourceHash ?? ctx.sourceHash, createdAt: Date.now(), author: 'tutor', status: 'active',
        action: { ...a, anchorRegionId: anchorId } as TutorAction,
        caption: a === visual && !hasNote && a.type !== 'plot_function' ? noteText : undefined,
        layout: lay, ...(lessonId ? { lesson: lessonId } : {}), ...(ex?.exam?.id ? { questionId: ex.exam.id } : {}),
      }
    }
    if (held.size) {
      // no free space in view: the student picks the spot (the chat already has the whole reply)
      const items = [...held.values()]
      opts.current.onNeedsPlacement?.({
        count: items.length,
        cancel: () => undefined,
        place: (at) => {
          const p2 = page()
          if (!p2 || p2.id !== ctx.pageId) return // never into another page
          let y = at.y
          const placedObjs: TutorObject[] = []
          // the tapped spot, or the first free spot straight below it: never over the student's work or earlier notes
          const spot = (w: number, h: number) => {
            const pg = { ...p2, tutorObjects: [...p2.tutorObjects, ...placedObjs] }
            const obstacles = blockObstacles(pg)
            for (let dy = 0; dy < 3000; dy += 24) if (!obstacles.some((o) => intersects(o, { x: at.x, y: y + dy, w, h }))) return { x: at.x, y: y + dy }
            return placeBlock(pg, w, h, { x: at.x - 60, y, w: 0, h: 0 })
          }
          for (const { a, block } of items) {
            if (block) {
              const s0 = spot(block.w, block.h)
              const strokes = moveBlock(block, s0.x, s0.y)
              const bounds = blockBounds({ strokes, w: block.w, h: block.h })
              placedObjs.push(toObject({ id: a.id, type: 'write_ink', anchorRegionId: 'page', text: a.type === 'draw_figure' ? figureText(a) : a.type === 'write_lines' ? a.lines.join('\n') : a.type === 'write_table' ? [a.header.join(' | '), ...a.rows.map((r) => r.join(' | '))].join('\n') : '', strokes, width: contentStyle.width, purpose: 'content', verified: a.type === 'draw_figure' || (a.type === 'write_table' ? a.unverifiedCells === 0 : a.type === 'write_lines' ? a.verified.every(Boolean) : true), tone: 'nova', colors: block.colors } as TutorAction, { ...bounds, leader: false }, `${ctx.requestId}:placed`))
              y = bounds.y + bounds.h + 24
            } else {
              const { w, h } = estimateSize(a)
              const s0 = spot(w, h)
              placedObjs.push(toObject(a, { x: s0.x, y: s0.y, w, h, leader: false }, `${ctx.requestId}:placed`))
              y = s0.y + h + 24
            }
          }
          opts.current.dispatch({ type: 'applyTutorBatch', pageId: p2.id, contentRevision: p2.contentRevision, batchId: `${ctx.requestId}:placed`, objects: placedObjs, turns: [] })
          opts.current.onBatchApplied(placedObjs.length, `${ctx.requestId}:placed`)
        },
      })
    }
    const objects: TutorObject[] = fresh.filter((a) => !held.has(a.id)).map((a0) => {
      const a = byId.get(a0.id) ?? a0
      const anchorId = regionById.has(a.anchorRegionId) || a.anchorRegionId === 'page' ? a.anchorRegionId : ctx.regionId
      return {
        id: a.id,
        requestId: ctx.requestId,
        batchId: ctx.requestId,
        anchorRegionId: anchorId,
        sourceHash: regionById.get(anchorId)?.sourceHash ?? ctx.sourceHash,
        createdAt: Date.now(),
        author: 'tutor',
        status: 'active',
        action: { ...a, anchorRegionId: anchorId } as TutorAction,
        caption: a === visual && !hasNote && a.type !== 'plot_function' ? noteText : undefined,
        layout: layout.get(a.id) ?? { x: 40, y: 40, w: 300, h: 80, leader: false },
        ...(lessonId ? { lesson: lessonId } : {}),
        ...(ex?.exam?.id ? { questionId: ex.exam.id } : {}),
      }
    })
    const turns: Turn[] = []
    const now = Date.now()
    if (!ex?.acked) turns.push({ role: 'student', text: payload.question || intentLabel(payload.intent), at: now, problemId }) // already shown with the instant verdict
    const wrote = objects.some((o) => o.action.type !== 'highlight_region' && o.action.type !== 'speak') || held.size > 0
    turns.push({ role: 'tutor', text: res.explanation, ...(res.detail ? { detail: res.detail } : {}), at: now, problemId, ...(wrote ? { batchId: ctx.requestId } : {}) })
    const assisted = payload.intent !== 'check' && payload.intent !== 'plot'
    for (const id of replaced) opts.current.dispatch({ type: 'dismissTutor', pageId: p.id, id })
    // make sure the endless sheet covers whatever NOVA just wrote, so it can be scrolled to
    const farX = Math.max(0, ...objects.map((o) => o.layout.x + o.layout.w)), farY = Math.max(0, ...objects.map((o) => o.layout.y + o.layout.h))
    if (farX > p.width - 200 || farY > p.height - 200) opts.current.dispatch({ type: 'ensureSize', pageId: p.id, width: Math.ceil((farX + 400) / 400) * 400, height: Math.ceil((farY + 400) / 400) * 400 })
    opts.current.dispatch({ type: 'applyTutorBatch', pageId: p.id, contentRevision: ctx.contentRevision, batchId: ctx.requestId, objects, turns, assistanceFor: assisted && problemId ? problemId : undefined })
    // remember the deterministic verdict on the line it is about (a step, or a stand-alone line checked against itself)
    const checked = payload.current ?? payload.problem
    const against = payload.current ? payload.problem : payload.problem
    if (res.check && checked && against && checked.accepted && against.accepted && res.check.status !== 'needs_clarification') {
      const cur = p.regions.find((r) => r.id === checked.regionId)
      if (cur) {
        opts.current.dispatch({
          type: 'setCheck',
          pageId: p.id,
          regionId: cur.id,
          sourceHash: cur.sourceHash,
          check: { status: res.check.status, message: res.check.message, problemSolution: res.check.problemSolution, currentSolution: res.check.currentSolution, againstProblemId: against.regionId, problemText: against.text },
        })
        if (problemId && payload.current) opts.current.dispatch({ type: 'recordStep', pageId: p.id, problemId, regionId: cur.id, text: checked.text, status: res.check.status })
      }
    }
    trace(ctx.requestId, 'help-applied', { objects: objects.length })
    if (objects.length) opts.current.onBatchApplied(objects.length, ctx.requestId)
    // asked by voice → answered aloud (unless spoken replies are muted); "always speak" reads every reply.
    // The key is the reply's turn, so its chat bubble shows Play/Stop; a blocked or failed voice leaves the text and page.
    const askedByVoice = speakReplies.current.delete(ctx.requestId)
    const steppedThisTurn = !!stepSessionRef.current && stepSessionRef.current.id.startsWith(ctx.requestId)
    if (!steppedThisTurn && (opts.current.speechEnabled || (askedByVoice && voiceRepliesOn()))) {
      const sp = actions.find((a) => a.type === 'speak') as Extract<TutorAction, { type: 'speak' }> | undefined
      void speak(sp?.text ?? res.explanation, `turn:${now}`)
    }
  }

  const cancel = useCallback(() => {
    tutorGen.current++
    solveSeq.current++
    helpCtl.current?.abort() // queued reads, joined reads and waits of the help request stop too
    tutorAbort.current?.abort()
    scheduler.cancelAll() // and any reading in flight: Stop ends every wait
    stopSpeaking()
    stepSessionRef.current = null
    setStepSession(null)
    setStatus({ state: 'idle' })
  }, [scheduler])

  /** The Solve button: a linear equation gets the explained solution (arrows, red moves, notes); anything else goes to the tutor. */
  /** One tap on Solve does everything: read the line if needed, graph a graph, otherwise write the worked answer. */
  const solveHere = useCallback(async (regionId: string) => {
    const budget = newBudget() // the Full-solution clock starts now and is passed on to the request
    const token = ++solveSeq.current
    const current = () => token === solveSeq.current // a newer request (another line, another question) took over
    dropClarify(regionId)
    setStatus({ state: 'working', anchorRegionId: regionId, message: 'Solving…' })
    let p = page()
    if (!readingText(p?.readings[regionId])) {
      try {
        await ensureReading(regionId, budget) // ONE bounded reading attempt, inside the help budget
      } catch (e) {
        // the read failed or timed out: say so and offer Retry / typing it — never start a second hidden wait
        const f = e instanceof ApiFailure ? e : new ApiFailure('READ_FAILED', 'NOVA could not read this line.', true)
        if (!current()) return
        if (f.code === 'CANCELLED') return setStatus({ state: 'idle' })
        return setStatus({ state: 'error', message: f.message, retryable: true, retry: () => void solveHere(regionId), anchorRegionId: regionId, edit: regionId })
      }
      if (!current()) return
      p = page()
    }
    const region = p?.regions.find((r) => r.id === regionId)
    const text = readingText(p?.readings[regionId]) ?? ''
    if (!text) return setStatus({ state: 'notice', message: 'NOVA has no reading for this line yet. Type the expression to continue.', anchorRegionId: regionId, edit: regionId })
    // an unconfirmed reading is never solved: the student confirms or corrects it first (one tap), then NOVA solves it
    if (p?.readings[regionId]?.state !== 'accepted') {
      solveAfterConfirm.current.add(regionId)
      return setStatus({ state: 'notice', message: `Check what NOVA read first: “${text}”. Confirm or correct it and NOVA solves it.`, anchorRegionId: regionId, edit: regionId })
    }
    // a graph only for "y = f(x)" / "f(x) = …": derivatives, integrals and limits are never sent to plotting
    if (/^\s*(y|f\s*\(\s*x\s*\))\s*=/.test(text) && !/d\s*\/\s*d|∫|lim|[∪∩∈]/i.test(text)) {
      setStatus({ state: 'idle' })
      return void ask('plot', '', regionId)
    }
    // calculus / limits go straight to the exact worked solution (the auto path would make a needless model call first)
    const closedCalculus = /∫|d\s*\/\s*d|d[a-z]\s*\/\s*d[a-z]|\blim\b/i.test(text)
    try {
      if (region && !region.typedId && !closedCalculus && (await react(regionId, region.sourceHash, true))) return current() && setStatus({ state: 'idle' })
    } catch {
      /* the exact path could not finish it: the solve request below shows its own result */
    }
    if (!current() || budget.signal.aborted) return // never start this line's request after a newer one or after Stop
    setStatus({ state: 'idle' })
    await ask('solve', '', regionId, { budget })
  }, [react, ask])

  /** The student settled NOVA's notation question: their choice becomes the line's confirmed text (no OCR), then the
   *  action they asked for runs again. */
  const resolveClarify = useCallback(async (regionId: string, text: string) => {
    const c = clarifyRef.current[regionId]
    if (!c) return
    dropClarify(regionId)
    const p = page(), region = p?.regions.find((r) => r.id === c.regionId)
    if (!p || !region || region.sourceHash !== c.sourceHash) return // the line changed since NOVA asked: the question no longer applies
    if (region.typedId) {
      const b = p.typed?.find((x) => x.id === region.typedId)
      if (b) opts.current.dispatch({ type: 'editTyped', pageId: p.id, id: b.id, text, display: text, w: b.w })
    } else opts.current.dispatch({ type: 'acceptReading', pageId: p.id, regionId: c.regionId, text })
    await waitFor(() => readingText(page()?.readings[c.regionId]) === text)
    if (c.intent === 'solve' && !c.exam) await solveHere(c.regionId)
    else await ask(c.intent, c.question0, c.exam ? null : c.regionId, c.exam ? { exam: c.exam, anchorRect: c.anchorRect, workRegionId: c.workRegionId ?? c.regionId } : undefined)
  }, [solveHere, ask])

  /** The student answered one of NOVA's own symbol questions: re-read locally with the answer. Resolved → the reading is
   *  shown for confirmation (not auto-accepted) and the cloud request is cancelled; still unsure → the next question. */
  const answerLocal = useCallback(async (regionId: string, q: { index: number; question: string; options: string[] }, choice: string) => {
    const lp = localRef.current[regionId]
    const p = page(), region = p?.regions.find((r) => r.id === regionId)
    if (!lp || !p || !region || region.sourceHash !== lp.sourceHash) return
    const generation = (localAnswerSeq.current.get(regionId) ?? 0) + 1
    localAnswerSeq.current.set(regionId, generation)
    const interpretation = p.readings[regionId]?.interpretationRevision ?? 0
    const answers: LocalAnswers = { labels: { ...(lp.answers.labels ?? {}) }, oneNumber: [...(lp.answers.oneNumber ?? [])], twoNumbers: [...(lp.answers.twoNumbers ?? [])] }
    if (q.question.startsWith('Is this one number')) (choice === q.options[0] ? answers.oneNumber! : answers.twoNumbers!).push(q.index)
    else answers.labels![q.index] = choice
    const strokes = region.sourceStrokeIds.map((id) => p.strokes.find((s) => s.id === id)?.points).filter((s): s is NonNullable<typeof s> => !!s && s.length > 0)
    const lr = await readLocally(strokes, answers).catch(() => null)
    if (!lr) return
    const now = page(), current = now?.regions.find((r) => r.id === regionId)
    if (!now || now.id !== p.id || !current || current.sourceHash !== lp.sourceHash || localAnswerSeq.current.get(regionId) !== generation ||
      (now.readings[regionId]?.interpretationRevision ?? 0) > interpretation) return
    if (lr.result.status === 'clarify') { setLocalPending((prev) => ({ ...prev, [regionId]: { sourceHash: lp.sourceHash, read: lr.result, answers } })); return }
    // "Something else" is not a transcription. In particular, an integral is outside the small model's vocabulary:
    // keep BharatCode reading the original ink instead of cancelling it and offering a □ for confirmation.
    if (!canOfferLocalReading(lr.result)) {
      setLocalPending((prev) => ({ ...prev, [regionId]: { sourceHash: lp.sourceHash, read: lr.result, answers } }))
      return
    }
    readCtl.current.get(regionId)?.abort(new DOMException('answered by the student', 'AbortError')) // no longer needed
    setLocalPending((prev) => { const n = { ...prev }; delete n[regionId]; return n })
    acceptLocal(p.id, regionId, lp.sourceHash, lr.result.literal, 'local-v3g + student', false)
  }, [])

  /** The student confirmed or corrected a line's reading (no new ink): stop any read still running for it and calculate
   *  once for the confirmed text. Results for the earlier text are discarded by react()'s interpretation guard. */
  const reactAccepted = useCallback((regionId: string, text: string) => {
    const p = page(), region = p?.regions.find((r) => r.id === regionId)
    if (!p || !region) return
    readCtl.current.get(regionId)?.abort(new DOMException('confirmed by the student', 'AbortError'))
    setLocalPending((prev) => { if (!prev[regionId]) return prev; const n = { ...prev }; delete n[regionId]; return n })
    if (solveAfterConfirm.current.delete(regionId)) { setTimeout(() => solveRef.current(regionId), 120); return } // they had asked for the solution
    void react(regionId, region.sourceHash, false, text.trim().slice(0, 160))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** The student confirmed NOVA's own (unsure) reading: accept it, stop the cloud read, let the exact engine answer. */
  const useLocal = useCallback((regionId: string) => {
    const lp = localRef.current[regionId]
    const p = page(), region = p?.regions.find((r) => r.id === regionId)
    if (!lp || !p || !region || region.sourceHash !== lp.sourceHash || !canOfferLocalReading(lp.read)) return
    readCtl.current.get(regionId)?.abort(new DOMException('confirmed by the student', 'AbortError'))
    setLocalPending((prev) => { const n = { ...prev }; delete n[regionId]; return n })
    trace(`${regionId}:${region.sourceHash}`, 'local', { status: 'confirmed', reliable: true, gate: 'student confirmed', text: lp.read.literal })
    acceptLocal(p.id, regionId, lp.sourceHash, lp.read.literal, 'local-v3g + student', true)
    if (solveAfterConfirm.current.delete(regionId)) setTimeout(() => solveRef.current(regionId), 120)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  solveRef.current = (regionId: string) => void solveHere(regionId)

  return { useLocal, reactAccepted, phases, status, setStatus, ask, readNow, contentChanged, cancel, scheduler, solveHere, localPending, answerLocal, clarifies, dropClarify, resolveClarify, stepSession, startStepSession, stepContinue, stepRepeat, stepPause, stepSimpler, stepShowAll, stepClose }
}

export function intentLabel(intent: Intent): string {
  return { ask: 'Question', hint: 'Give me a hint', explain: 'Explain this', check: 'Check my step', complete: 'Show the next step', plot: 'Graph this line', solve: 'Solve this', teach: 'Teach me' }[intent]
}
