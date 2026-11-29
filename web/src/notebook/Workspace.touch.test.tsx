// Real Workspace handlers with native default/capture assertions. jsdom cannot
// reproduce Safari's callout UI; a physical iPad long-press remains a manual check.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Workspace } from './Workspace'
import { newPage } from './doc'
import { surfaceTarget } from './surfaceInput'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Props = Parameters<typeof Workspace>[0]
let container: HTMLDivElement
let root: Root
let props: Props
let host: HTMLDivElement
let captured: Map<number, Element>
let capture: ReturnType<typeof vi.fn>

beforeEach(() => {
  captured = new Map()
  capture = vi.fn(function (this: Element, id: number) { captured.set(id, this) })
  vi.stubGlobal('ResizeObserver', class {
    callback: () => void
    constructor(callback: () => void) { this.callback = callback }
    observe() { this.callback() }
    disconnect() {}
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, left: 0, top: 0, width: 800, height: 600, bottom: 600, right: 800, toJSON() {} })
  const context = new Proxy({}, { get: (_target, key) => key === 'measureText' ? () => ({ width: 10 }) : vi.fn(), set: () => true })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as CanvasRenderingContext2D)
  Object.defineProperties(Element.prototype, {
    setPointerCapture: { configurable: true, value: capture },
    hasPointerCapture: { configurable: true, value: function (this: Element, id: number) { return captured.get(id) === this } },
    releasePointerCapture: { configurable: true, value: function (this: Element, id: number) { if (captured.get(id) === this) captured.delete(id) } },
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  props = {
    page: newPage('notebook', 'Page'), tool: 'pen', colour: '#000', width: 3.6,
    stylusOnly: false, lasso: false, view: { scale: 1, tx: 0, ty: 0 },
    setView: vi.fn(), onSize: vi.fn(), onCommitStroke: vi.fn(), onErase: vi.fn(), onSelect: vi.fn(),
    onPenDown: vi.fn(), onPenUp: vi.fn(), onPenDetected: vi.fn(), pageLayer: null, screenLayer: null,
  }
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const name of ['setPointerCapture', 'hasPointerCapture', 'releasePointerCapture']) delete (Element.prototype as unknown as Record<string, unknown>)[name]
  vi.useRealTimers()
})

async function render(patch: Partial<Props> = {}) {
  props = { ...props, ...patch }
  await act(async () => root.render(<Workspace {...props} />))
  host = container.querySelector('[data-testid=workspace]')!
}

async function pointer(target: Element, type: string, id = 1, x = 30, y = 40, pointerType = 'touch') {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 })
  Object.defineProperties(e, { pointerId: { value: id }, pointerType: { value: pointerType }, pressure: { value: .5 } })
  await act(async () => { target.dispatchEvent(e) })
  return e
}

async function event(target: Element, type: string) {
  const e = new Event(type, { bubbles: true, cancelable: true })
  await act(async () => { target.dispatchEvent(e) })
  return e
}

describe('finger writing on the notebook', () => {
  it('claims a held finger on displayed text, then commits the stroke including its sparse final position', async () => {
    vi.useFakeTimers()
    await render({ pageLayer: <p data-testid="math">x + 2 = 7</p> })
    const text = container.querySelector('[data-testid=math]')!
    expect((await pointer(text, 'pointerdown')).defaultPrevented).toBe(true)
    expect(captured.get(1)).toBe(host) // never the replaceable text node
    expect((await event(text, 'touchstart')).defaultPrevented).toBe(true)
    expect((await event(text, 'selectstart')).defaultPrevented).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(900) })
    await pointer(host, 'pointermove', 1, 50, 60)
    await pointer(host, 'pointerup', 1, 90, 100)
    expect(props.onCommitStroke).toHaveBeenCalledOnce()
    expect(vi.mocked(props.onCommitStroke).mock.calls[0][0].at(-1)).toMatchObject({ x: 90, y: 100 })
    expect(props.onPenDown).toHaveBeenCalledOnce()
    expect(props.onPenUp).toHaveBeenCalledOnce()
  })

  it('preserves a fast down/up stroke, and does not duplicate an already-received endpoint', async () => {
    await render()
    await pointer(host, 'pointerdown', 1, 10, 10)
    await pointer(host, 'pointerup', 1, 80, 50)
    expect(vi.mocked(props.onCommitStroke).mock.calls[0][0]).toHaveLength(2)
    await pointer(host, 'pointerdown', 2, 100, 100)
    await pointer(host, 'pointermove', 2, 120, 120)
    await pointer(host, 'pointerup', 2, 120, 120)
    expect(vi.mocked(props.onCommitStroke).mock.calls[1][0]).toHaveLength(2)
  })

  it.each(['pointercancel', 'lostpointercapture'])('%s discards the active stroke and allows the next finger stroke', async (type) => {
    await render()
    await pointer(host, 'pointerdown')
    await pointer(host, 'pointermove', 1, 80, 90)
    await pointer(host, type)
    await pointer(host, 'pointerup', 1, 100, 100)
    expect(props.onCommitStroke).not.toHaveBeenCalled()
    expect(props.onPenUp).toHaveBeenCalledOnce()
    await pointer(host, 'pointerdown', 2, 20, 20)
    await pointer(host, 'pointerup', 2, 40, 60)
    expect(props.onCommitStroke).toHaveBeenCalledOnce()
    expect(props.onPenUp).toHaveBeenCalledTimes(2)
  })

  it('keeps drawing when the original overlay disappears', async () => {
    await render({ pageLayer: <span data-testid="temporary">NOVA is reading</span> })
    const original = container.querySelector('[data-testid=temporary]')!
    await pointer(original, 'pointerdown')
    await render({ pageLayer: null })
    await pointer(host, 'pointermove', 1, 80, 80)
    await pointer(host, 'pointerup', 1, 100, 100)
    expect(props.onCommitStroke).toHaveBeenCalledOnce()
  })

  it('uses two fingers to pan/pinch, never commits the interrupted ink and resumes writing afterward', async () => {
    await render()
    await pointer(host, 'pointerdown', 1, 100, 100)
    await pointer(host, 'pointermove', 1, 110, 100)
    await pointer(host, 'pointerdown', 2, 200, 100)
    await pointer(host, 'pointermove', 1, 130, 130)
    expect(props.setView).toHaveBeenCalled()
    expect(props.onPenUp).toHaveBeenCalledOnce()
    await pointer(host, 'pointerup', 1, 130, 130)
    await pointer(host, 'pointerup', 2, 200, 100)
    expect(props.onCommitStroke).not.toHaveBeenCalled()
    await pointer(host, 'pointerdown', 3, 50, 50)
    await pointer(host, 'pointerup', 3, 80, 90)
    expect(props.onCommitStroke).toHaveBeenCalledOnce()
  })

  it('keeps the explicitly enabled stylus-only preference', async () => {
    await render({ stylusOnly: true })
    await pointer(host, 'pointerdown')
    await pointer(host, 'pointermove', 1, 60, 70)
    await pointer(host, 'pointerup')
    expect(props.setView).toHaveBeenCalled()
    expect(props.onCommitStroke).not.toHaveBeenCalled()
  })
})

describe('controls and editable text keep native behaviour', () => {
  it('captures a pending mouse tap on its control, releases it outside and recovers from lost control capture', async () => {
    await render({ screenLayer: <div data-pass-ink><button data-testid="pass">Read</button></div> })
    const button = container.querySelector('[data-testid=pass]')!
    await pointer(button, 'pointerdown', 1, 30, 40, 'mouse')
    expect(captured.get(1)).toBe(button)
    // A captured up is delivered to the control even outside the workspace.
    await pointer(button, 'pointerup', 1, 900, 700, 'mouse')
    expect(captured.has(1)).toBe(false)
    await pointer(button, 'pointerdown', 2, 30, 40, 'mouse')
    await pointer(button, 'lostpointercapture', 2, 30, 40, 'mouse')
    await pointer(host, 'pointerdown', 3, 50, 50, 'mouse')
    await pointer(host, 'pointerup', 3, 70, 70, 'mouse')
    expect(props.onCommitStroke).toHaveBeenCalledOnce()
    expect(props.onPenDown).toHaveBeenCalledOnce()
    expect(props.onPenUp).toHaveBeenCalledOnce()
  })

  it('does not intercept input, editable text, or real toolbar buttons', async () => {
    const onClick = vi.fn()
    await render({ screenLayer: <><input data-testid="input" /><div contentEditable suppressContentEditableWarning data-testid="editable">copy this</div><button onClick={onClick}>Open</button></> })
    for (const target of container.querySelectorAll('input, [contenteditable], button')) {
      expect((await pointer(target, 'pointerdown')).defaultPrevented).toBe(false)
      expect((await event(target, 'touchstart')).defaultPrevented).toBe(false)
      expect((await event(target, 'selectstart')).defaultPrevented).toBe(false)
    }
    await act(async () => (container.querySelector('button') as HTMLButtonElement).click())
    expect(onClick).toHaveBeenCalledOnce()
    expect(props.onCommitStroke).not.toHaveBeenCalled()
    expect(capture).not.toHaveBeenCalled()
    expect(surfaceTarget(container.querySelector('input'))).toBe('native')
  })

  it('a pass-ink button still taps, a drag writes, and a later unrelated click is not swallowed', async () => {
    const onClick = vi.fn(), unrelated = vi.fn()
    await render({ screenLayer: <><div data-pass-ink><button data-testid="pass" onClick={onClick}>Read</button></div><button data-testid="other" onClick={unrelated}>Menu</button></> })
    const button = container.querySelector('[data-testid=pass]')!
    await pointer(button, 'pointerdown')
    await pointer(button, 'pointerup')
    await act(async () => button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })))
    expect(onClick).toHaveBeenCalledOnce()
    expect(props.onCommitStroke).not.toHaveBeenCalled()
    await pointer(button, 'pointerdown', 2)
    await pointer(button, 'pointermove', 2, 80, 80)
    // Transfer from the original target's implicit capture must not cancel the stroke.
    await pointer(button, 'lostpointercapture', 2)
    await pointer(host, 'pointerup', 2, 100, 100)
    expect(props.onCommitStroke).toHaveBeenCalledOnce()
    await act(async () => button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })))
    expect(onClick).toHaveBeenCalledOnce()
    await act(async () => container.querySelector('[data-testid=other]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })))
    expect(unrelated).toHaveBeenCalledOnce()
  })
})
