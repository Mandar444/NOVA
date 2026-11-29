import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { docReducer, initialState, newNotebook, type DocAction } from '../notebook/doc'
import type { LocalRead, LocalResult } from '../recognition/localReader'
import { useNova } from './useNova'
import type { RequestContext } from './api'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const h = vi.hoisted(() => ({ local: vi.fn(), recognize: vi.fn(), auto: vi.fn() }))
vi.mock('../recognition/localReader', async (original) => ({ ...await original<typeof import('../recognition/localReader')>(), readLocally: h.local, localReaderEnabled: () => true, warmLocalReader: () => {} }))
vi.mock('../recognition/render', () => ({ renderRegion: async () => ({ png: 'test-crop', width: 100, height: 80, crop: { x: 0, y: 0, w: 100, h: 80 } }) }))
vi.mock('./api', async (original) => {
  const mod = await original<typeof import('./api')>()
  return { ...mod, api: { ...mod.api, recognize: h.recognize, auto: h.auto } }
})

const token = (label: string) => ({ label, p: 0.95, alternatives: [], bbox: { minx: 0, maxx: 10, miny: 0, maxy: 40, w: 10, h: 40 }, strokeIdx: [0] })
const slash: LocalResult = { status: 'clarify', literal: '/', result: null, verdict: null, reason: '', reliable: false, gate: [], tokens: [token('/')],
  guards: [{ index: 0, guard: 'G1' }], clarify: [{ index: 0, question: 'Is this 1 or / ?', options: ['1', '/', 'something else'] }] }
const local = (result: LocalResult): LocalRead => ({ result, ms: 1, model: null })
let root: Root | null = null
let div: HTMLDivElement
let nova: ReturnType<typeof useNova>
let resolveCloud: (text: string) => void
let cloudSignal: AbortSignal | undefined

async function setup(tiny = false) {
  const stateRef = { current: initialState(newNotebook('test')) }
  const pageId = stateRef.current.doc.notebook.orderedPageIds[0]
  stateRef.current = docReducer(stateRef.current, { type: 'addStroke', pageId, newRegionId: 'r', stroke: {
    id: 's', points: [{ x: 30, y: 30 }, { x: 30 + (tiny ? 2 : 10), y: 30 + (tiny ? 3 : 50) }], width: 3, colour: '#000', createdAt: 0, author: 'student',
  } })
  h.local.mockResolvedValue(local(slash))
  h.auto.mockResolvedValue({ kind: 'none' })
  h.recognize.mockImplementation((payload: { context: RequestContext }, signal?: AbortSignal) => new Promise((resolve, reject) => {
    cloudSignal = signal
    resolveCloud = (rawText) => resolve({ context: payload.context, rawText, alternatives: [], needsClarification: false, status: 'expression', model: 'mock' })
    signal?.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' })), { once: true })
  }))
  const dispatch = vi.fn((action: DocAction) => { stateRef.current = docReducer(stateRef.current, action) })
  function Harness() {
    nova = useNova({ stateRef, pageId, dispatch, assist: true, autoAnswer: true, speechEnabled: false, background: { current: null }, penActive: { current: false }, onCapReached() {}, onBatchApplied() {} })
    return null
  }
  div = document.createElement('div'); document.body.appendChild(div); root = createRoot(div)
  await act(async () => root!.render(<Harness />))
  const page = () => stateRef.current.doc.pages[pageId]
  return { stateRef, pageId, page, dispatch }
}

async function beginRead() {
  let pending!: Promise<void>
  await act(async () => { pending = nova.readNow('r'); for (let i = 0; i < 8; i++) await Promise.resolve() })
  expect(h.recognize).toHaveBeenCalledTimes(1)
  return { pending }
}
beforeEach(() => { vi.clearAllMocks(); cloudSignal = undefined })
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = null; div?.remove() })

describe('local/cloud handwriting handoff', () => {
  it('cloud agreement does not silently settle a pending 1/slash question', async () => {
    const { page } = await setup()
    const { pending } = await beginRead()
    await act(async () => { resolveCloud('/'); await pending })
    expect(page().readings.r.state).toBe('needs_clarification')
    expect(page().readings.r.acceptedText).toBeUndefined()
    expect(nova.localPending.r.read.clarify).toHaveLength(1)
    expect(h.auto).not.toHaveBeenCalled()
  })
  it('something else leaves cloud recognition running for an integral outside local vocabulary', async () => {
    const { page } = await setup()
    const { pending } = await beginRead()
    h.local.mockResolvedValueOnce(local({ ...slash, status: 'unsupported', literal: '□', tokens: [token('something else')], clarify: [], guards: [] }))
    await act(async () => nova.answerLocal('r', slash.clarify[0], 'something else'))
    expect(cloudSignal?.aborted).toBe(false)
    expect(page().readings.r).toBeUndefined()
    await act(async () => { resolveCloud('∫ x dx'); await pending })
    expect(page().readings.r.acceptedText).toBe('∫ x dx')
  })
  it('a late local correction cannot cancel the newer ink reading or replace its text', async () => {
    const { page, dispatch } = await setup()
    const { pending } = await beginRead()
    let finishAnswer!: (v: LocalRead) => void
    h.local.mockImplementationOnce(() => new Promise<LocalRead>((resolve) => { finishAnswer = resolve }))
    let correction!: Promise<void>
    await act(async () => { correction = nova.answerLocal('r', slash.clarify[0], '1') })
    page().regions[0] = { ...page().regions[0], sourceHash: 'new-ink' }
    await act(async () => { finishAnswer(local({ ...slash, status: 'number', literal: '1', tokens: [token('1')], guards: [], clarify: [] })); await correction })
    expect(cloudSignal?.aborted).toBe(false)
    expect(dispatch.mock.calls.some(([a]) => a.type === 'setReading')).toBe(false)
    await act(async () => { resolveCloud('/'); await pending })
    expect(page().readings.r).toBeUndefined()
  })
  it('explicit Read sends a small selected symbol through recognition', async () => {
    const { page } = await setup(true)
    const { pending } = await beginRead()
    await act(async () => { resolveCloud('x'); await pending })
    expect(h.local).toHaveBeenCalledTimes(1)
    expect(page().readings.r.rawText).toBe('x')
  })
})
