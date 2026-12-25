import { parseTiming } from './trace'
import type { CheckResult, PlotData, TutorAction } from '../notebook/types'

export const CLIENT_DEADLINE_MS = 118_000 // the server gives the model up to 110 s

export interface RequestContext {
  requestId: string
  pageId: string
  contentRevision: number
  regionId: string
  sourceHash: string
  selectionRevision: number
  interpretationRevision: number
}

export class ApiFailure extends Error {
  readonly code: string
  readonly retryable: boolean
  readonly status: number
  constructor(code: string, message: string, retryable: boolean, status = 0) {
    super(message)
    this.code = code
    this.retryable = retryable
    this.status = status
  }
}

// ---- hosted test site: a shared access code keeps the model credit safe (asked once, kept on this device)
const ACCESS_KEY = 'nova.accessCode'
let codePrompt: Promise<string | null> | null = null
function storedCode(): string {
  try {
    return localStorage.getItem(ACCESS_KEY) ?? ''
  } catch {
    return ''
  }
}
function askForCode(wrong: boolean): Promise<string | null> {
  codePrompt ??= new Promise<string | null>((resolve) => {
    // a microtask later, so parallel requests share one prompt
    setTimeout(() => {
      const v = window.prompt(wrong && storedCode() ? 'That access code did not work. Enter the NOVA access code:' : 'Enter the NOVA access code (ask the person who shared this link):')?.trim() || null
      if (v) {
        try {
          localStorage.setItem(ACCESS_KEY, v)
        } catch {
          /* private mode: ask again next time */
        }
      }
      codePrompt = null
      resolve(v)
    }, 0)
  })
  return codePrompt
}
function withAccess(init: RequestInit): RequestInit {
  const code = storedCode()
  if (!code) return init
  const headers = new Headers(init.headers)
  headers.set('X-Nova-Access', code)
  return { ...init, headers }
}

async function call<T>(path: string, init: RequestInit, signal?: AbortSignal): Promise<T> {
  try {
    return await callOnce<T>(path, withAccess(init), signal)
  } catch (e) {
    if (!(e instanceof ApiFailure) || e.code !== 'ACCESS_REQUIRED') throw e
    const code = await askForCode(true)
    if (!code) throw e
    return callOnce<T>(path, withAccess(init), signal)
  }
}

async function callOnce<T>(path: string, init: RequestInit, signal?: AbortSignal): Promise<T> {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(new DOMException('deadline', 'TimeoutError')), CLIENT_DEADLINE_MS)
  const onAbort = () => ctl.abort(signal?.reason)
  signal?.addEventListener('abort', onAbort)
  try {
    let res: Response
    try {
      res = await fetch(path, { ...init, signal: ctl.signal })
    } catch (e) {
      if (signal?.aborted && signal.reason?.name === 'TimeoutError') throw new ApiFailure('TIMEOUT', signal.reason.message || 'NOVA took too long to read this line. Your ink is safe.', true)
      if (signal?.aborted) throw new ApiFailure('CANCELLED', 'Request cancelled.', false)
      if ((e as DOMException)?.name === 'TimeoutError' || ctl.signal.reason?.name === 'TimeoutError') throw new ApiFailure('TIMEOUT', 'NOVA took too long to answer. Your ink is safe.', true)
      throw new ApiFailure('NETWORK', 'Cannot reach the NOVA server. Is it running?', true)
    }
    let body: unknown = null
    try {
      body = await res.json()
    } catch {
      /* non-JSON */
    }
    if (!res.ok) {
      const err = (body as { error?: { code: string; message: string; retryable: boolean } } | null)?.error
      if (err) throw new ApiFailure(err.code, err.message, err.retryable, res.status)
      throw new ApiFailure('HTTP_' + res.status, `Server error ${res.status}.`, res.status >= 500, res.status)
    }
    if (body && typeof body === 'object') (body as { _timing?: Record<string, number> })._timing = parseTiming(res.headers.get('x-nova-timing'))
    return body as T
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

const json = (body: unknown, budgetMs?: number): RequestInit => ({
  method: 'POST',
  // the server never spends longer than what is left of the attempt's budget
  headers: budgetMs ? { 'Content-Type': 'application/json', 'X-Nova-Deadline-Ms': String(Math.max(0, Math.floor(budgetMs))) } : { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

/** One interactive attempt (write a line → its reading and NOVA's answer), end to end. The server may override it. */
export let INTERACTIVE_DEADLINE_MS = 90_000
/** One help request (read the line if needed + teach), end to end. The server may override it. */
export let TEACHING_DEADLINE_MS = 100_000
export function setTeachingDeadline(ms: number | undefined) {
  if (ms && ms >= 10_000 && ms <= 600_000) TEACHING_DEADLINE_MS = ms
}
export function setInteractiveDeadline(ms: number | undefined) {
  if (ms && ms >= 5_000 && ms <= 600_000) INTERACTIVE_DEADLINE_MS = ms
}

export interface Capabilities {
  version: string
  features: Record<string, boolean>
  mathScopes: string[]
  limits: Record<string, number>
  provider: { name: string; model: string; keyConfigured: boolean; modelsReachable: boolean | null; visionSmokeTested: boolean | null; lastTestedAt: string | null; lastError: string | null; visionReading: string | null }
  speech: { installed: boolean; model: string; loaded: boolean; lastError: string | null; maxSeconds: number }
}

export interface RecognizeResult {
  context: RequestContext
  status: 'expression' | 'incomplete' | 'none' | 'ambiguous'
  rawText: string
  alternatives: string[]
  needsClarification: boolean
  note?: string | null
  model: string
  latencyMs: number
}

export interface TutorResult {
  context: RequestContext
  explanation: string
  detail?: string | null
  note?: string | null
  actions: TutorAction[]
  check?: (Omit<CheckResult, 'againstProblemId' | 'problemText'> & { context: RequestContext }) | null
  verifiedBy: 'deterministic' | 'model' | 'none'
  model?: string | null
  latencyMs: number
  clarify?: Clarification | null
  lesson?: { topic: string; stage: string | null; question: string; state?: Record<string, string>; diagram?: string } | null
}

/** Notation NOVA must settle with the student before computing (missing dx, scope of a square, what dy/dx means). */
export interface Clarification {
  regionId: string
  kind: string
  question: string
  options: { label: string; text: string }[]
  allowEdit: boolean
  template?: string | null // an editable starting point, e.g. "∫_?^1166 x^2" (never invented values)
}

export interface TutorPayload {
  context: RequestContext
  intent: 'ask' | 'hint' | 'explain' | 'check' | 'complete' | 'plot' | 'solve' | 'teach'
  lesson?: { id: string; topic: string; state?: Record<string, string> | null; acknowledged?: boolean } | null
  question: string
  problem?: { regionId: string; text: string; accepted: boolean } | null
  current?: { regionId: string; text: string; accepted: boolean } | null
  history: { role: 'student' | 'tutor'; text: string }[]
  plotExpression?: string | null
  regionIds: string[]
  pageLines?: { regionId: string; text: string; accepted: boolean }[]
  exam?: { id?: string; number: string; text: string; answer: string; reveal: boolean } | null
  level?: 'beginner' | 'intermediate' | 'advanced'
  language?: 'en' | 'hi' | 'hinglish'
  teachMode?: 'learn' | 'solve'
}

export const api = {
  capabilities: () => call<Capabilities>('/api/v1/capabilities', { method: 'GET' }),
  testConnection: (vision: boolean) => call<Record<string, unknown>>('/api/v1/connection/test', json({ vision })),
  recognize: (body: { context: RequestContext; regionPng: string; regionWidth: number; regionHeight: number }, signal?: AbortSignal, budgetMs?: number) =>
    call<RecognizeResult>('/api/v1/recognize', json(body, budgetMs), signal),
  tutor: (body: TutorPayload, signal?: AbortSignal, budgetMs?: number) => call<TutorResult>('/api/v1/tutor', json(body, budgetMs), signal),
  /** NOVA's exact verdict on a lesson answer (no model call): only for verified keys and one clear answer. */
  lessonCheck: (body: { state: Record<string, string> | null; reply: string; exam?: TutorPayload['exam'] }, signal?: AbortSignal) =>
    call<{ verdict: 'correct' | 'incorrect' | null; text: string | null }>('/api/v1/lesson/check', json(body), signal),
  check: (body: { context: RequestContext; problem: string; current: string; confirmed: boolean }) =>
    call<{ status: CheckResult['status']; message: string; problemSolution?: string; currentSolution?: string; context: RequestContext }>('/api/v1/check', json(body)),
  plot: (body: { context: RequestContext; expression: string }) => call<{ plot: PlotData; context: RequestContext }>('/api/v1/plot', json(body)),
  auto: (body: { context: RequestContext; text: string; problem?: string | null; autoAnswer: boolean; diagramPng?: string }, signal?: AbortSignal, budgetMs?: number) =>
    call<{ context: RequestContext; kind: 'answer' | 'mark' | 'solution' | 'none'; verdict: 'correct' | 'incorrect' | 'equivalent' | 'different' | 'solved' | 'none'; answer?: string | null; steps?: string[]; notes?: string[]; moves?: ({ find: string; becomes: string } | null)[]; suggest?: 'graph' | 'solve' | 'none'; message?: string | null }>('/api/v1/auto', json(body, budgetMs), signal),
  paperAnalyze: (body: { requestId: string; pageIndex: number; png: string; lines: { id: string; text: string }[] }) =>
    call<{ pageIndex: number; latencyMs: number; questions: { number: string; text: string; lineIds: string[]; bbox: number[]; kind: string; options: string[]; answer: string; answerVerified: boolean; corrected: boolean }[] }>('/api/v1/paper/analyze', json(body)),
  practice: (body: { requestId: string; topic?: string; example?: string; count: number }) =>
    call<{ topic: string; latencyMs: number; questions: { number: string; text: string; kind: string; options: string[]; answer: string; answerVerified: boolean; corrected: boolean }[] }>('/api/v1/practice', json(body)),
  paperGrade: (items: { id: string; kind: string; answer: string; student: string }[]) =>
    call<{ id: string; verdict: 'correct' | 'incorrect' | 'unanswered' }[]>('/api/v1/paper/grade', json({ items })),
  interpretMath: (body: { requestId: string; transcript: string; attempt: string }, signal?: AbortSignal, budgetMs = 20_000) =>
    call<{ text: string; question: string | null; options: string[]; model?: string }>('/api/v1/interpret-math', json(body, budgetMs), signal),
  readCircuit: (body: { requestId: string; imagePng: string }, signal?: AbortSignal, budgetMs = 25_000) =>
    call<{ title: string; components: { id: string; kind: 'battery' | 'resistor' | 'bulb' | 'ammeter' | 'voltmeter' | 'switch'; label: string; from: string; to: string; value?: number | null; closed?: boolean }[]; notes: string; model?: string }>('/api/v1/circuit/read', json(body, budgetMs), signal),
  transcribe: (requestId: string, audio: Blob, signal?: AbortSignal) => {
    const fd = new FormData()
    fd.append('requestId', requestId)
    const ext = audio.type.includes('ogg') ? 'ogg' : audio.type.includes('mp4') ? 'm4a' : 'webm'
    fd.append('audio', audio, `question.${ext}`)
    return call<{ transcript: string; durationS: number; latencyMs: number }>('/api/v1/transcribe', { method: 'POST', body: fd }, signal)
  },
}
